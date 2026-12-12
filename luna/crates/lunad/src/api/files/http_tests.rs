use super::*;
use crate::api;
use crate::drives::DriveManager;
use crate::drives::mount::shared_mock;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Method, Request as HttpReq};
use tower::ServiceExt;

const CLIENT: std::net::SocketAddr = std::net::SocketAddr::new(
    std::net::IpAddr::V4(std::net::Ipv4Addr::new(127, 0, 0, 1)),
    54321,
);

fn test_app(mount: &std::path::Path) -> (tempfile::TempDir, axum::Router) {
    let (dir, app, _) = test_app_with_state(mount);
    (dir, app)
}

fn test_app_with_state(
    mount: &std::path::Path,
) -> (tempfile::TempDir, axum::Router, crate::AppState) {
    let dir = tempfile::tempdir().unwrap();
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    crate::photos::set_test_host_db_path(&dir.path().join("luna.db"));
    let prefix = luna_core::marker::pick_prefix(mount).unwrap();
    crate::drives::drive_db::create(
        mount,
        &luna_core::marker::Marker::new("photos", "Photos"),
        &prefix,
    )
    .unwrap();
    crate::db::upsert_drive(
        &conn,
        "photos",
        "Photos",
        "as_is",
        "ext4",
        "sda",
        mount.to_str().unwrap(),
    )
    .unwrap();
    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = crate::AppState::new(conn, drive_manager, dir.path());
    let app = api::router()
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::auth::guard,
        ))
        .with_state(state.clone());
    (dir, app, state)
}

fn json_req(
    method: Method,
    uri: &str,
    body: &str,
    cookie: Option<&str>,
    csrf: Option<&str>,
) -> HttpReq<Body> {
    let mut builder = HttpReq::builder()
        .method(method)
        .uri(uri)
        .header("content-type", "application/json");
    if let Some(c) = cookie {
        builder = builder.header("cookie", c);
    }
    if let Some(t) = csrf {
        builder = builder.header("x-csrf-token", t);
    }
    let mut http = builder.body(Body::from(body.to_string())).unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    http
}

fn auth_cookies(res: &axum::response::Response) -> (String, String) {
    let mut session = String::new();
    let mut csrf = String::new();
    for value in res.headers().get_all(axum::http::header::SET_COOKIE) {
        let s = value.to_str().unwrap();
        let part = s.split(';').next().unwrap_or("");
        if part.starts_with("luna_session=") {
            session = part.to_string();
        } else if let Some(token) = part.strip_prefix("luna_csrf=") {
            csrf = token.to_string();
        }
    }
    (session, csrf)
}

fn cookie_header(session: &str, csrf: &str) -> String {
    format!("{session}; luna_csrf={csrf}")
}

async fn call(app: &axum::Router, r: HttpReq<Body>) -> axum::response::Response {
    app.clone().oneshot(r).await.unwrap()
}

static LIST_QUERIES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// A member's listing must cost a bounded number of queries, not a few
/// per entry: 600 files here would be thousands of statements if the
/// drive row and the member's grants were looked up per entry.
#[test]
fn member_listing_issues_a_bounded_number_of_queries() {
    use std::sync::atomic::Ordering;
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    for i in 0..600 {
        std::fs::write(mount.path().join(format!("family/file{i}.txt")), b"x").unwrap();
    }
    let dir = tempfile::tempdir().unwrap();
    let mut conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    crate::drives::drive_db::create(
        mount.path(),
        &luna_core::marker::Marker::new("photos", "Photos"),
        &luna_core::marker::pick_prefix(mount.path()).unwrap(),
    )
    .unwrap();
    crate::db::upsert_drive(
        &conn,
        "photos",
        "Photos",
        "as_is",
        "ext4",
        "sda",
        mount.path().to_str().unwrap(),
    )
    .unwrap();
    crate::db::insert_access_member(
        &conn,
        &crate::db::AccessMemberRow {
            id: "g1".into(),
            subject_kind: crate::access::KIND_PATH.into(),
            drive_id: "photos".into(),
            path: "family".into(),
            album_id: String::new(),
            user_id: "sam".into(),
            caps: crate::access::CAP_VIEW,
            created_by: "test".into(),
        },
    )
    .unwrap();
    conn.trace_v2(
        rusqlite::trace::TraceEventCodes::SQLITE_TRACE_STMT,
        Some(|_: rusqlite::trace::TraceEvent<'_>| {
            LIST_QUERIES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }),
    )
    .unwrap();
    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = crate::AppState::new(conn, drive_manager, dir.path());
    let sam = crate::auth::CurrentUser {
        id: "sam".into(),
        username: "sam".into(),
        role: "member".into(),
    };

    LIST_QUERIES.store(0, Ordering::Relaxed);
    let entries = visible_entries(&state, &sam, "photos", "family").unwrap();
    assert_eq!(entries.len(), 600);
    assert!(
        entries
            .iter()
            .all(|e| e.caps.contains("view") || !e.caps.is_empty())
    );
    let queries = LIST_QUERIES.load(Ordering::Relaxed);
    assert!(
        queries < 40,
        "listing 600 files issued {queries} queries; per-entry lookups are back"
    );
}

async fn admin_and_sam(app: &axum::Router) -> (String, String, String) {
    let res = call(
        app,
        json_req(
            Method::POST,
            "/api/v1/auth/register",
            r#"{"username":"max","display_name":"Max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let res = call(
        app,
        json_req(
            Method::POST,
            "/api/v1/auth/login",
            r#"{"username":"max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    let (admin_session, admin_csrf) = auth_cookies(&res);
    let admin_cookie = cookie_header(&admin_session, &admin_csrf);
    let res = call(
        app,
        json_req(
            Method::POST,
            "/api/v1/auth/register",
            r#"{"username":"sam","display_name":"Sam","password":"hunter22hunter1"}"#,
            Some(&admin_cookie),
            Some(&admin_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let sam_id = v["id"].as_str().unwrap().to_string();
    let res = call(
        app,
        json_req(
            Method::POST,
            "/api/v1/auth/login",
            r#"{"username":"sam","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    let (sam_session, sam_csrf) = auth_cookies(&res);
    (cookie_header(&sam_session, &sam_csrf), sam_csrf, sam_id)
}

#[tokio::test]
async fn mkdir_creates_folder_and_respects_grants() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    std::fs::create_dir_all(mount.path().join("secret")).unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_ALL,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/mkdir",
            r#"{"path":"family/album"}"#,
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    assert!(mount.path().join("family/album").is_dir());

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/mkdir",
            r#"{"path":"secret/nope"}"#,
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    assert!(!mount.path().join("secret/nope").exists());
}

async fn body_json(res: axum::response::Response) -> serde_json::Value {
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn private_items_are_the_owners_not_the_admins() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_ALL,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/auth/login",
            r#"{"username":"max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    let (admin_session, admin_csrf) = auth_cookies(&res);
    let admin_cookie = cookie_header(&admin_session, &admin_csrf);
    let post = |uri: &'static str, body: &'static str, cookie: &str, csrf: &str| {
        json_req(Method::POST, uri, body, Some(cookie), Some(csrf))
    };
    let get = |uri: &str, cookie: &str| {
        let mut r = HttpReq::builder()
            .method(Method::GET)
            .uri(uri)
            .header("cookie", cookie)
            .body(Body::empty())
            .unwrap();
        r.extensions_mut().insert(ConnectInfo(CLIENT));
        r
    };

    // Sam makes a private folder and puts a file in it.
    let res = call(
        &app,
        post(
            "/api/v1/drives/photos/files/mkdir",
            r#"{"path":"family/Vault","private":true}"#,
            &sam_cookie,
            &sam_csrf,
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let res = call(
        &app,
        post(
            "/api/v1/drives/photos/files/create",
            r#"{"path":"family/Vault/note.txt"}"#,
            &sam_cookie,
            &sam_csrf,
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    // On disk it is not a folder called Vault.
    assert!(!mount.path().join("family/Vault").exists());

    // The same name is taken, whether or not the person can see why.
    for (cookie, csrf) in [(&sam_cookie, &sam_csrf), (&admin_cookie, &admin_csrf)] {
        let res = call(
            &app,
            post(
                "/api/v1/drives/photos/files/mkdir",
                r#"{"path":"family/Vault"}"#,
                cookie,
                csrf,
            ),
        )
        .await;
        assert_eq!(res.status(), StatusCode::CONFLICT);
    }

    // Sam sees it, flagged; the Admin's listing has nothing.
    let sam_list = body_json(
        call(
            &app,
            get("/api/v1/drives/photos/files?path=family", &sam_cookie),
        )
        .await,
    )
    .await;
    assert_eq!(sam_list[0]["name"], "Vault");
    assert_eq!(sam_list[0]["private"], true);
    let admin_list = body_json(
        call(
            &app,
            get("/api/v1/drives/photos/files?path=family", &admin_cookie),
        )
        .await,
    )
    .await;
    assert!(admin_list.as_array().unwrap().is_empty(), "{admin_list}");
    let inside = call(
        &app,
        get("/api/v1/drives/photos/files?path=family/Vault", &sam_cookie),
    )
    .await;
    assert_eq!(inside.status(), 200);
    assert_eq!(body_json(inside).await[0]["name"], "note.txt");

    // The Admin can't open it, stat it, or read what is inside.
    for uri in [
        "/api/v1/drives/photos/files?path=family/Vault",
        "/api/v1/drives/photos/files/stat?path=family/Vault",
        "/api/v1/drives/photos/files/stat?path=family/Vault/note.txt",
    ] {
        let res = call(&app, get(uri, &admin_cookie)).await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN, "{uri}");
    }
    let stat = body_json(
        call(
            &app,
            get(
                "/api/v1/drives/photos/files/stat?path=family/Vault",
                &sam_cookie,
            ),
        )
        .await,
    )
    .await;
    assert_eq!(stat["private"], true);

    // Deleting the folder around it would delete it.
    let mut del = HttpReq::builder()
        .method(Method::DELETE)
        .uri("/api/v1/drives/photos/files?path=family")
        .header("cookie", &admin_cookie)
        .header("x-csrf-token", &admin_csrf)
        .body(Body::empty())
        .unwrap();
    del.extensions_mut().insert(ConnectInfo(CLIENT));
    assert_eq!(call(&app, del).await.status(), StatusCode::FORBIDDEN);
    assert!(crate::private::item_at(mount.path(), "family/Vault").is_some());

    // Renaming keeps it private and under its new name.
    let res = call(
        &app,
        post(
            "/api/v1/drives/photos/files/rename",
            r#"{"path":"family/Vault","new_name":"Safe"}"#,
            &sam_cookie,
            &sam_csrf,
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let sam_list = body_json(
        call(
            &app,
            get("/api/v1/drives/photos/files?path=family", &sam_cookie),
        )
        .await,
    )
    .await;
    assert_eq!(sam_list[0]["name"], "Safe");
    assert_eq!(sam_list[0]["private"], true);

    // Its owner can open a private file by its real name.
    let res = call(
        &app,
        get(
            "/api/v1/drives/photos/files/content?path=family/Safe/note.txt",
            &sam_cookie,
        ),
    )
    .await;
    assert_eq!(res.status(), 200);

    // A zip of the trash never carries a private item to an Admin.
    let mut del = HttpReq::builder()
        .method(Method::DELETE)
        .uri("/api/v1/drives/photos/files?path=family/Safe")
        .header("cookie", &sam_cookie)
        .header("x-csrf-token", &sam_csrf)
        .body(Body::empty())
        .unwrap();
    del.extensions_mut().insert(ConnectInfo(CLIENT));
    assert_eq!(call(&app, del).await.status(), 200);
    let res = call(
        &app,
        get(
            "/api/v1/drives/photos/files/content?path=.luna-trash",
            &admin_cookie,
        ),
    )
    .await;
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains("note.txt"));
}

/// The delete guard and the delete itself run under one lock: a member with
/// Full on the folder is still refused while *someone else's* private item
/// lives inside, and the item survives.
#[tokio::test]
async fn a_member_cannot_delete_a_folder_holding_another_persons_private_item() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    let (admin_cookie, admin_csrf) = admin_login(&app).await;
    {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_ALL,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }
    // The Admin puts a private folder inside the one Sam may edit.
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/mkdir",
            r#"{"path":"family/Vault","private":true}"#,
            Some(&admin_cookie),
            Some(&admin_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);

    let mut del = HttpReq::builder()
        .method(Method::DELETE)
        .uri("/api/v1/drives/photos/files?path=family")
        .header("cookie", &sam_cookie)
        .header("x-csrf-token", &sam_csrf)
        .body(Body::empty())
        .unwrap();
    del.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, del).await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    let body = body_json(res).await;
    assert_eq!(
        body["error"],
        "This folder can't be deleted because it holds items you can't see. An Admin can help."
    );
    assert_eq!(body["code"], "holds_private");
    assert!(body.get("owners").is_none() && body.get("items").is_none());
    assert!(
        crate::private::item_at(mount.path(), "family/Vault").is_some(),
        "the private item must survive the refused delete"
    );

    // The Admin is refused too, but is told whose items are inside.
    let mut del = HttpReq::builder()
        .method(Method::DELETE)
        .uri("/api/v1/drives/photos/files?path=family")
        .header("cookie", &admin_cookie)
        .header("x-csrf-token", &admin_csrf)
        .body(Body::empty())
        .unwrap();
    del.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, del).await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    let body = body_json(res).await;
    assert_eq!(body["code"], "holds_private");
    assert_eq!(body["owners"], serde_json::json!(["Max"]));
    assert!(
        crate::private::item_at(mount.path(), "family/Vault").is_some(),
        "the private item must survive the Admin's refused delete"
    );
}

/// The private items' own owner is told which items block the delete.
#[tokio::test]
async fn an_owner_is_told_which_of_their_items_block_a_folder_delete() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_ALL,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/mkdir",
            r#"{"path":"family/Diary","private":true}"#,
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let mut del = HttpReq::builder()
        .method(Method::DELETE)
        .uri("/api/v1/drives/photos/files?path=family")
        .header("cookie", &sam_cookie)
        .header("x-csrf-token", &sam_csrf)
        .body(Body::empty())
        .unwrap();
    del.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, del).await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    let body = body_json(res).await;
    assert_eq!(body["code"], "holds_private");
    assert_eq!(body["items"], serde_json::json!(["Diary"]));
    assert!(crate::private::item_at(mount.path(), "family/Diary").is_some());
}

/// An ordinary file deleted out of a private folder stays private in
/// the trash — the row recording that must not depend on the boundary
/// still being at its old path, or existing at all.
#[tokio::test]
async fn a_child_deleted_from_a_private_folder_stays_private_in_trash() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    let (_dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = crate::db::open(&_dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_ALL,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }
    let admin_login = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/auth/login",
            r#"{"username":"max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    let (admin_session, admin_csrf) = auth_cookies(&admin_login);
    let admin_cookie = cookie_header(&admin_session, &admin_csrf);
    let post = |uri: &'static str, body: &'static str, cookie: &str, csrf: &str| {
        json_req(Method::POST, uri, body, Some(cookie), Some(csrf))
    };
    let get = |uri: &str, cookie: &str| {
        let mut r = HttpReq::builder()
            .method(Method::GET)
            .uri(uri)
            .header("cookie", cookie)
            .body(Body::empty())
            .unwrap();
        r.extensions_mut().insert(ConnectInfo(CLIENT));
        r
    };
    let del = |path: &str, cookie: &str, csrf: &str| {
        let mut r = HttpReq::builder()
            .method(Method::DELETE)
            .uri(format!("/api/v1/drives/photos/files?path={path}"))
            .header("cookie", cookie)
            .header("x-csrf-token", csrf)
            .body(Body::empty())
            .unwrap();
        r.extensions_mut().insert(ConnectInfo(CLIENT));
        r
    };
    let trash_names = |cookie: &str| {
        let app = app.clone();
        let cookie = cookie.to_string();
        async move {
            let v = body_json(
                call(
                    &app,
                    get("/api/v1/drives/photos/files?path=.luna-trash", &cookie),
                )
                .await,
            )
            .await;
            v.as_array()
                .unwrap()
                .iter()
                .map(|e| e["name"].as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        }
    };

    // Sam's private folder, ordinary file inside it, file to trash.
    assert_eq!(
        call(
            &app,
            post(
                "/api/v1/drives/photos/files/mkdir",
                r#"{"path":"family/Vault","private":true}"#,
                &sam_cookie,
                &sam_csrf,
            ),
        )
        .await
        .status(),
        200
    );
    assert_eq!(
        call(
            &app,
            post(
                "/api/v1/drives/photos/files/create",
                r#"{"path":"family/Vault/note.txt"}"#,
                &sam_cookie,
                &sam_csrf,
            ),
        )
        .await
        .status(),
        200
    );
    assert_eq!(
        call(&app, del("family/Vault/note.txt", &sam_cookie, &sam_csrf))
            .await
            .status(),
        200
    );

    // Sam sees it; the Admin's trash list and reads do not.
    assert_eq!(trash_names(&sam_cookie).await.len(), 1);
    assert!(trash_names(&admin_cookie).await.is_empty());
    let entry = trash_names(&sam_cookie).await[0].clone();
    let res = call(
        &app,
        get(
            &format!("/api/v1/drives/photos/files/content?path=.luna-trash/{entry}"),
            &admin_cookie,
        ),
    )
    .await;
    assert_ne!(res.status(), 200, "admin read of trashed private child");

    // The boundary moves — the deleted child still isn't the Admin's.
    assert_eq!(
        call(
            &app,
            post(
                "/api/v1/drives/photos/files/rename",
                r#"{"path":"family/Vault","new_name":"Moved"}"#,
                &sam_cookie,
                &sam_csrf,
            ),
        )
        .await
        .status(),
        200
    );
    assert!(trash_names(&admin_cookie).await.is_empty());

    // The boundary itself is trashed and purged — provenance still holds.
    assert_eq!(
        call(&app, del("family/Moved", &sam_cookie, &sam_csrf))
            .await
            .status(),
        200
    );
    let folder = trash_names(&sam_cookie)
        .await
        .into_iter()
        .find(|n| n.ends_with("Moved"))
        .unwrap();
    let purge_body = format!(r#"{{"path":".luna-trash/{folder}"}}"#);
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/purge",
            &purge_body,
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    assert!(crate::private::under(mount.path(), "").is_empty());
    assert_eq!(trash_names(&sam_cookie).await, vec![entry.clone()]);
    assert!(trash_names(&admin_cookie).await.is_empty());
    let res = call(
        &app,
        get(
            &format!("/api/v1/drives/photos/files/content?path=.luna-trash/{entry}"),
            &admin_cookie,
        ),
    )
    .await;
    assert_ne!(
        res.status(),
        200,
        "admin read after the boundary was purged"
    );
}

#[tokio::test]
async fn create_makes_file_and_respects_grants() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    std::fs::create_dir_all(mount.path().join("secret")).unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_ALL,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/create",
            r#"{"path":"family/note.txt"}"#,
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    assert!(mount.path().join("family/note.txt").is_file());
    assert_eq!(
        std::fs::read(mount.path().join("family/note.txt")).unwrap(),
        b""
    );

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/create",
            r#"{"path":"secret/nope.txt"}"#,
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    assert!(!mount.path().join("secret/nope.txt").exists());

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/create",
            r#"{"path":"family/note.txt"}"#,
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
}

#[tokio::test]
async fn multipart_path_mismatch_is_forbidden() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    std::fs::create_dir_all(mount.path().join("secret")).unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_ALL,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }

    let boundary = "----luna";
    let body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"path\"\r\n\r\nsecret\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"x.txt\"\r\nContent-Type: text/plain\r\n\r\nhi\r\n--{boundary}--\r\n"
    );
    let mut http = HttpReq::builder()
        .method(Method::POST)
        .uri("/api/v1/drives/photos/files/upload?path=family")
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .header("cookie", &sam_cookie)
        .header("x-csrf-token", &sam_csrf)
        .body(Body::from(body))
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, http).await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    assert!(!mount.path().join("secret/x.txt").exists());
}

#[tokio::test]
async fn oversized_multipart_path_field_is_refused() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_ALL,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }

    let boundary = "----luna";
    let big_path = "a".repeat(MAX_PATH_FIELD_BYTES + 1);
    let body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"path\"\r\n\r\n{big_path}\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"x.txt\"\r\nContent-Type: text/plain\r\n\r\nhi\r\n--{boundary}--\r\n"
    );
    let mut http = HttpReq::builder()
        .method(Method::POST)
        .uri("/api/v1/drives/photos/files/upload?path=family")
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .header("cookie", &sam_cookie)
        .header("x-csrf-token", &sam_csrf)
        .body(Body::from(body))
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, http).await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert!(!mount.path().join("family/a/a/x.txt").exists());
}

#[tokio::test]
async fn list_without_drive_database_rebuilds_it_and_lists_the_files() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("photo.jpg"), b"jpeg").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    crate::db::upsert_drive(
        &conn,
        "photos",
        "Photos",
        "as_is",
        "ext4",
        "sda",
        mount.path().to_str().unwrap(),
    )
    .unwrap();
    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = crate::AppState::new(conn, drive_manager, dir.path());
    let app = api::router()
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::auth::guard,
        ))
        .with_state(state);
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/auth/register",
            r#"{"username":"max","display_name":"Max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/auth/login",
            r#"{"username":"max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    let (session, csrf) = auth_cookies(&res);
    let mut http = HttpReq::builder()
        .method(Method::GET)
        .uri("/api/v1/drives/photos/files")
        .header("cookie", cookie_header(&session, &csrf))
        .body(Body::empty())
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, http).await;
    // The drive is here and its files are here; only Luna's own bookkeeping
    // went missing. Luna rebuilds that instead of sending the person off to
    // remove and re-add a drive that is working fine.
    assert_eq!(res.status(), StatusCode::OK);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert!(
        entries
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["name"] == "photo.jpg"),
        "the drive's files still list: {entries}"
    );
    // And the microdb is back on the drive, so the next request is a plain open.
    assert!(crate::drives::drive_db::find_db_file(mount.path()).is_some());
}

#[cfg(unix)]
#[tokio::test]
async fn grant_symlink_list_is_forbidden() {
    use std::os::unix::fs::symlink;
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    std::fs::create_dir_all(mount.path().join("secret")).unwrap();
    std::fs::write(mount.path().join("secret/note.txt"), b"nope").unwrap();
    symlink(
        mount.path().join("secret"),
        mount.path().join("family/escape"),
    )
    .unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }
    let mut http = HttpReq::builder()
        .method(Method::GET)
        .uri("/api/v1/drives/photos/files?path=family/escape")
        .header("cookie", &sam_cookie)
        .header("x-csrf-token", &sam_csrf)
        .body(Body::empty())
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, http).await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
}

fn list_trash_names(mount: &std::path::Path) -> Vec<String> {
    let trash = crate::drives::layout::Layout::detect(mount)
        .unwrap()
        .trash_dir(mount);
    std::fs::read_dir(trash)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n != ".meta")
        .collect()
}

#[tokio::test]
async fn trash_list_filters_by_write_grant() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    std::fs::create_dir_all(mount.path().join("secret")).unwrap();
    std::fs::write(mount.path().join("family/a.txt"), b"a").unwrap();
    std::fs::write(mount.path().join("secret/b.txt"), b"b").unwrap();
    let (_dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = crate::db::open(&_dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_ALL,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }

    let admin_login = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/auth/login",
            r#"{"username":"max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    let (admin_session, admin_csrf) = auth_cookies(&admin_login);
    let admin_cookie = cookie_header(&admin_session, &admin_csrf);

    for path in ["family/a.txt", "secret/b.txt"] {
        let mut http = HttpReq::builder()
            .method(Method::DELETE)
            .uri(format!("/api/v1/drives/photos/files?path={path}"))
            .header("cookie", &admin_cookie)
            .header("x-csrf-token", &admin_csrf)
            .body(Body::empty())
            .unwrap();
        http.extensions_mut().insert(ConnectInfo(CLIENT));
        let res = call(&app, http).await;
        assert_eq!(res.status(), 200, "delete {path}");
    }

    let mut http = HttpReq::builder()
        .method(Method::GET)
        .uri("/api/v1/drives/photos/files?path=.luna-trash")
        .header("cookie", &sam_cookie)
        .header("x-csrf-token", &sam_csrf)
        .body(Body::empty())
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, http).await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let items = v.as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["original_path"], "family/a.txt");

    let secret_item = list_trash_names(mount.path())
        .into_iter()
        .find(|name| name.contains("b.txt"))
        .unwrap();
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/purge",
            &format!(r#"{{"path":".luna-trash/{secret_item}"}}"#),
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn trash_list_forbidden_without_write_grant() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = crate::db::open(&_dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }
    let mut http = HttpReq::builder()
        .method(Method::GET)
        .uri("/api/v1/drives/photos/files?path=.luna-trash")
        .header("cookie", &sam_cookie)
        .header("x-csrf-token", &sam_csrf)
        .body(Body::empty())
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, http).await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn folder_download_returns_zip() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("album")).unwrap();
    std::fs::write(mount.path().join("album/beach.jpg"), b"photo").unwrap();
    let (_dir, app) = test_app(mount.path());
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/auth/register",
            r#"{"username":"max","display_name":"Max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let admin_login = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/auth/login",
            r#"{"username":"max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    let (session, csrf) = auth_cookies(&admin_login);
    let cookie = cookie_header(&session, &csrf);

    let mut http = HttpReq::builder()
        .method(Method::GET)
        .uri("/api/v1/drives/photos/files/content?path=album&download=1")
        .header("cookie", &cookie)
        .header("x-csrf-token", &csrf)
        .body(Body::empty())
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, http).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        res.headers()
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("application/zip")
    );
    let disposition = res
        .headers()
        .get(axum::http::header::CONTENT_DISPOSITION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(disposition.contains("album.zip"), "{disposition}");
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    assert!(body.as_ref().starts_with(b"PK"));
}

#[tokio::test]
async fn folder_without_download_flag_is_rejected() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("album")).unwrap();
    let (_dir, app) = test_app(mount.path());
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/auth/register",
            r#"{"username":"max","display_name":"Max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let admin_login = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/auth/login",
            r#"{"username":"max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    let (session, csrf) = auth_cookies(&admin_login);
    let cookie = cookie_header(&session, &csrf);
    let mut http = HttpReq::builder()
        .method(Method::GET)
        .uri("/api/v1/drives/photos/files/content?path=album")
        .header("cookie", &cookie)
        .header("x-csrf-token", &csrf)
        .body(Body::empty())
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, http).await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn scoped_upload_to_multi_level_missing_dirs_is_allowed() {
    // Regression: a write grant used to be refused whenever more than one
    // destination level was missing — the access check only resolved the
    // request's immediate parent, so `family/a/b` 403'd for a folder grant
    // on `family` even though the create path would have made both.
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    std::fs::create_dir_all(mount.path().join("secret")).unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_ALL,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }

    // Chunked-upload create (POST /api/v1/uploads).
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/uploads",
            r#"{"drive_id":"photos","path":"family/a/b","name":"n.txt","size":3}"#,
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);

    // Multipart upload (POST /api/v1/drives/{id}/files/upload).
    let boundary = "----luna";
    let body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"path\"\r\n\r\nfamily/x/y\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"m.txt\"\r\nContent-Type: text/plain\r\n\r\nhi\r\n--{boundary}--\r\n"
    );
    let mut http = HttpReq::builder()
        .method(Method::POST)
        .uri("/api/v1/drives/photos/files/upload?path=family/x/y")
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .header("cookie", &sam_cookie)
        .header("x-csrf-token", &sam_csrf)
        .body(Body::from(body))
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, http).await;
    assert_eq!(res.status(), 200);
    // Small uploads land in the RAM dirty cache and flush on a blocking
    // task — poll briefly for the durable file.
    let dest = mount.path().join("family/x/y/m.txt");
    for _ in 0..100 {
        if dest.is_file() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(dest.is_file());

    // Outside the grant still refuses, even for missing paths.
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/uploads",
            r#"{"drive_id":"photos","path":"secret/a/b","name":"n.txt","size":3}"#,
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    assert!(!mount.path().join("secret/a").exists());
}

async fn admin_cookie(app: &axum::Router) -> (String, String) {
    let res = call(
        app,
        json_req(
            Method::POST,
            "/api/v1/auth/register",
            r#"{"username":"max","display_name":"Max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    admin_login(app).await
}

/// Login-only variant for tests that already registered "max"
/// (`admin_and_sam` registers him on the way to sam's session).
async fn admin_login(app: &axum::Router) -> (String, String) {
    let res = call(
        app,
        json_req(
            Method::POST,
            "/api/v1/auth/login",
            r#"{"username":"max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    let (session, csrf) = auth_cookies(&res);
    (cookie_header(&session, &csrf), csrf)
}

async fn delete_path(app: &axum::Router, cookie: &str, csrf: &str, path: &str) -> String {
    let mut http = HttpReq::builder()
        .method(Method::DELETE)
        .uri(format!("/api/v1/drives/photos/files?path={path}"))
        .header("cookie", cookie)
        .header("x-csrf-token", csrf)
        .body(Body::empty())
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(app, http).await;
    assert_eq!(res.status(), 200, "delete {path}");
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    v["trash_path"].as_str().unwrap().to_string()
}

async fn get_files(
    app: &axum::Router,
    cookie: &str,
    csrf: &str,
    path: &str,
) -> axum::response::Response {
    let mut http = HttpReq::builder()
        .method(Method::GET)
        .uri(format!(
            "/api/v1/drives/photos/files?path={}",
            urlencoding(path)
        ))
        .header("cookie", cookie)
        .header("x-csrf-token", csrf)
        .body(Body::empty())
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    call(app, http).await
}

fn urlencoding(path: &str) -> String {
    path.replace('%', "%25")
        .replace('/', "%2F")
        .replace(' ', "%20")
}

#[tokio::test]
async fn trash_browses_like_a_folder() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("docs/sub")).unwrap();
    std::fs::write(mount.path().join("docs/report.txt"), b"hi").unwrap();
    std::fs::write(mount.path().join("docs/sub/deep.txt"), b"deep").unwrap();
    let (_dir, app) = test_app(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;

    let docs_trash = delete_path(&app, &cookie, &csrf, "docs").await;
    assert!(docs_trash.starts_with(".luna-trash/"));

    // The trash root lists like a folder, annotated with origins.
    let res = get_files(&app, &cookie, &csrf, ".luna-trash").await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let entries = entries.as_array().unwrap();
    assert_eq!(entries.len(), 1);
    let entry = &entries[0];
    assert_eq!(entry["kind"], "dir");
    assert_eq!(entry["original_name"], "docs");
    assert_eq!(entry["original_path"], "docs");
    assert!(entry["name"].as_str().unwrap() != "docs");

    // Trashed folders open and keep their real names inside.
    let res = get_files(&app, &cookie, &csrf, &docs_trash).await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let entries = entries.as_array().unwrap();
    assert_eq!(entries.len(), 2);
    let sub = entries
        .iter()
        .find(|e| e["name"] == "sub")
        .expect("sub dir listed by its real name");
    assert_eq!(sub["original_path"], "docs/sub");

    // Nested listing works too.
    let res = get_files(&app, &cookie, &csrf, &format!("{docs_trash}/sub")).await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(entries.as_array().unwrap()[0]["name"], "deep.txt");

    // Stat and content serve trash items read-only.
    let res = call(
        &app,
        json_req(
            Method::GET,
            &format!(
                "/api/v1/drives/photos/files/stat?path={}",
                urlencoding(&format!("{docs_trash}/report.txt"))
            ),
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let stat: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(stat["trashed_from"], "docs/report.txt");

    let res = call(
        &app,
        json_req(
            Method::GET,
            &format!(
                "/api/v1/drives/photos/files/content?path={}&download=1",
                urlencoding(&format!("{docs_trash}/report.txt"))
            ),
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let disposition = res
        .headers()
        .get(axum::http::header::CONTENT_DISPOSITION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    assert!(disposition.contains("report.txt"), "{disposition}");
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    assert_eq!(body.as_ref(), b"hi");

    // A trashed folder still downloads as a zip under its old name.
    let res = call(
        &app,
        json_req(
            Method::GET,
            &format!(
                "/api/v1/drives/photos/files/content?path={}&download=1",
                urlencoding(&docs_trash)
            ),
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let disposition = res
        .headers()
        .get(axum::http::header::CONTENT_DISPOSITION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    assert!(disposition.contains("docs.zip"), "{disposition}");

    // Writes into trash stay refused.
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/mkdir",
            r#"{"path":".luna-trash/newdir"}"#,
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_ne!(res.status(), 200);
}

/// Trashing a file inside a folder, then trashing the folder itself, must
/// leave BOTH entries in the trash. `delete_to_trash` drops every grant at or
/// under the trashed path, so the folder's own origin grant dies with it — the
/// listing must still find the entry it just moved (and the file trashed from
/// inside it) instead of hiding both behind a caps check on an origin that no
/// longer has any grants.
#[tokio::test]
async fn trashing_a_folder_that_held_a_trashed_file_keeps_both_in_trash() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("Documents/Taxes")).unwrap();
    std::fs::write(mount.path().join("Documents/notes.txt"), b"shopping").unwrap();
    std::fs::write(mount.path().join("Documents/readme.md"), b"# hi").unwrap();
    std::fs::write(mount.path().join("Documents/Taxes/2025 return.pdf"), b"pdf").unwrap();
    let (_dir, app) = test_app(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;

    // 1. Trash a file inside the folder.
    let file_trash = delete_path(&app, &cookie, &csrf, "Documents%2Fnotes.txt").await;
    assert!(file_trash.starts_with(".luna-trash/"));

    // 2. Trash the folder that held it.
    let folder_trash = delete_path(&app, &cookie, &csrf, "Documents").await;
    assert!(folder_trash.starts_with(".luna-trash/"));
    assert_ne!(file_trash, folder_trash);

    // 3. The drive root no longer lists the folder.
    let res = get_files(&app, &cookie, &csrf, "").await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let root: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert!(
        !root
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["name"] == "Documents"),
        "Documents should be gone from the drive root: {root}"
    );

    // 4. Both entries are in the trash, each with its own provenance.
    let res = get_files(&app, &cookie, &csrf, ".luna-trash").await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let entries = entries.as_array().unwrap();
    assert_eq!(
        entries.len(),
        2,
        "both trashed items must list: {entries:?}"
    );

    let folder = entries
        .iter()
        .find(|e| e["original_path"] == "Documents")
        .unwrap_or_else(|| panic!("trashed folder missing from the trash listing: {entries:?}"));
    assert_eq!(folder["kind"], "dir");
    assert_eq!(folder["original_name"], "Documents");

    let file = entries
        .iter()
        .find(|e| e["original_path"] == "Documents/notes.txt")
        .unwrap_or_else(|| panic!("trashed file missing from the trash listing: {entries:?}"));
    assert_eq!(file["kind"], "file");
    assert_eq!(file["original_name"], "notes.txt");

    // 5. The trashed folder still opens and keeps its children under their
    // real names, so a restore puts the whole tree back.
    let res = get_files(&app, &cookie, &csrf, &folder_trash).await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let kids: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let names: Vec<&str> = kids
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, vec!["Taxes", "readme.md"], "children: {names:?}");
}

/// A drive whose on-drive microdb went missing still shows its Trash. The
/// trash directory is found by the `.luna-<uuid>` prefix that microdb names,
/// so a plain "no marker → error" would answer with an empty trash and say the
/// person's deleted files are gone. Luna rebuilds the microdb under the same
/// id and prefix instead, and the entries come back — with no provenance, so
/// each falls back to its on-disk name.
#[tokio::test]
async fn a_drive_whose_microdb_went_missing_still_shows_its_trash() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("Documents")).unwrap();
    std::fs::write(mount.path().join("Documents/notes.txt"), b"shopping").unwrap();
    let (_dir, app) = test_app(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;

    // A real trashed entry, with its provenance recorded.
    let trash_path = delete_path(&app, &cookie, &csrf, "Documents%2Fnotes.txt").await;
    let entry = trash_path.rsplit('/').next().unwrap().to_string();

    // The microdb file is what went missing; the drive, its files and its
    // trash directory all stay exactly where they were.
    let prefix = crate::drives::drive_db::prefix_for(mount.path()).unwrap();
    std::fs::remove_file(
        mount
            .path()
            .join(luna_core::marker::marker_file_name(&prefix)),
    )
    .unwrap();
    assert!(
        crate::drives::drive_db::find_db_file(mount.path()).is_none(),
        "the marker really is gone"
    );

    // Trash still lists the entry, under its original name.
    let res = get_files(&app, &cookie, &csrf, ".luna-trash").await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let row = entries
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["name"] == entry.as_str())
        .unwrap_or_else(|| panic!("{entry} should still be listed: {entries}"));
    assert_eq!(row["original_name"], "notes.txt");

    // And the microdb came back under the prefix the trash still carries, so
    // the next delete lands in the same trash directory rather than a new one.
    assert_eq!(
        crate::drives::drive_db::prefix_for(mount.path()).as_deref(),
        Some(prefix.as_str())
    );
    let res = get_files(&app, &cookie, &csrf, "Documents").await;
    assert_eq!(res.status(), 200, "the drive browses again");
}

#[tokio::test]
async fn trash_folder_view_filters_by_origin_grant() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    std::fs::create_dir_all(mount.path().join("secret")).unwrap();
    std::fs::write(mount.path().join("family/a.txt"), b"a").unwrap();
    std::fs::write(mount.path().join("secret/b.txt"), b"b").unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_ALL,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }
    let admin_login = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/auth/login",
            r#"{"username":"max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    let (admin_session, admin_csrf) = auth_cookies(&admin_login);
    let admin_cookie = cookie_header(&admin_session, &admin_csrf);
    delete_path(&app, &admin_cookie, &admin_csrf, "family/a.txt").await;
    let secret_trash = delete_path(&app, &admin_cookie, &admin_csrf, "secret/b.txt").await;

    // Sam sees only the entry whose origin she could edit.
    let res = get_files(&app, &sam_cookie, &sam_csrf, ".luna-trash").await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let entries = entries.as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["original_path"], "family/a.txt");

    // And she cannot open or read the other entry.
    let res = get_files(&app, &sam_cookie, &sam_csrf, &secret_trash).await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
    let res = call(
        &app,
        json_req(
            Method::GET,
            &format!(
                "/api/v1/drives/photos/files/content?path={}",
                urlencoding(&secret_trash)
            ),
            "",
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn trash_root_lists_empty_when_never_used() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, app) = test_app(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let res = get_files(&app, &cookie, &csrf, ".luna-trash").await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(entries.as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn trash_root_stats_empty_when_never_used() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, app) = test_app(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let res = call(
        &app,
        json_req(
            Method::GET,
            "/api/v1/drives/photos/files/stat?path=.luna-trash",
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let stat: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(stat["name"], "Trash");
    assert_eq!(stat["kind"], "dir");
}

#[tokio::test]
async fn purging_the_trash_root_empties_it() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("a.txt"), b"a").unwrap();
    std::fs::write(mount.path().join("b.txt"), b"b").unwrap();
    let (_dir, app) = test_app(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let trash_a = delete_path(&app, &cookie, &csrf, "a.txt").await;
    let trash_b = delete_path(&app, &cookie, &csrf, "b.txt").await;

    // Purging the trash root itself removes every entry.
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/purge",
            r#"{"path":".luna-trash"}"#,
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);

    let res = get_files(&app, &cookie, &csrf, ".luna-trash").await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(entries.as_array().unwrap().len(), 0);
    for entry in [&trash_a, &trash_b] {
        let res = get_files(&app, &cookie, &csrf, entry).await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND, "{entry} is gone");
    }

    // Emptying an already-empty trash is a quiet no-op.
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/purge",
            r#"{"path":".luna-trash"}"#,
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
}

#[tokio::test]
async fn renaming_a_trash_entry_retitles_it() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("docs")).unwrap();
    std::fs::write(mount.path().join("docs/old.txt"), b"x").unwrap();
    let (_dir, app) = test_app(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let trash_rel = delete_path(&app, &cookie, &csrf, "docs/old.txt").await;

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/rename",
            &serde_json::json!({"path": trash_rel, "new_name": "new.txt"}).to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);

    // The listing shows the retitled name, never the nonce-prefixed
    // on-disk entry name.
    let res = get_files(&app, &cookie, &csrf, ".luna-trash").await;
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let entries = entries.as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["original_name"], "new.txt");
    assert_eq!(entries[0]["original_path"], "docs/new.txt");
    assert!(entries[0]["name"].as_str().unwrap().ends_with("-new.txt"));
}

async fn resolve_path(
    app: &axum::Router,
    cookie: &str,
    csrf: &str,
    path: &str,
) -> axum::response::Response {
    let mut http = HttpReq::builder()
        .method(Method::GET)
        .uri(format!(
            "/api/v1/drives/photos/files/resolve?path={}",
            urlencoding(path)
        ))
        .header("cookie", cookie)
        .header("x-csrf-token", csrf)
        .body(Body::empty())
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    call(app, http).await
}

#[tokio::test]
async fn old_links_follow_a_renamed_folder_until_it_is_trashed() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("Taxes/2024")).unwrap();
    std::fs::write(mount.path().join("Taxes/2024/w2.pdf"), b"x").unwrap();
    let (_dir, app) = test_app(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/rename",
            r#"{"path":"Taxes","new_name":"Old taxes"}"#,
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);

    let res = resolve_path(&app, &cookie, &csrf, "Taxes/2024/w2.pdf").await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let hit: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(hit["drive_id"], "photos");
    assert_eq!(hit["path"], "Old taxes/2024/w2.pdf");
    assert_eq!(hit["kind"], "file");

    // A path that still exists is never forwarded.
    let res = resolve_path(&app, &cookie, &csrf, "Old taxes").await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);

    // Trash ends the trail.
    delete_path(&app, &cookie, &csrf, &urlencoding("Old taxes")).await;
    let res = resolve_path(&app, &cookie, &csrf, "Taxes/2024/w2.pdf").await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn forwarding_never_reveals_a_folder_the_member_cannot_see() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    std::fs::write(mount.path().join("family/plan.txt"), b"x").unwrap();
    std::fs::create_dir_all(mount.path().join("secret")).unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    grant_path(&dir, &sam_id, "family", crate::access::CAP_VIEW);

    // The file moves somewhere Sam has no grant.
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    crate::files::move_rel(&conn, "photos", "family/plan.txt", "secret/plan.txt").unwrap();

    let res = resolve_path(&app, &sam_cookie, &sam_csrf, "family/plan.txt").await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);

    // Once Sam can see the new location, her old link follows it.
    grant_path(&dir, &sam_id, "secret", crate::access::CAP_VIEW);
    let res = resolve_path(&app, &sam_cookie, &sam_csrf, "family/plan.txt").await;
    assert_eq!(res.status(), 200);
}

#[tokio::test]
async fn moving_a_trash_item_out_uses_the_original_name() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("inbox")).unwrap();
    std::fs::write(mount.path().join("note.txt"), b"back").unwrap();
    let (_dir, app) = test_app(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let trash_rel = delete_path(&app, &cookie, &csrf, "note.txt").await;

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "photos",
                "from_path": trash_rel,
                "to_drive": "photos",
                "to_path": "inbox",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let job: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let job_id = job["id"].as_str().unwrap().to_string();

    for _ in 0..200 {
        let res = call(
            &app,
            json_req(
                Method::GET,
                &format!("/api/v1/jobs/{job_id}"),
                "",
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        if v["state"] == "done" {
            break;
        }
        assert_ne!(v["state"], "error", "{}", v["error"]);
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let names: Vec<String> = std::fs::read_dir(mount.path().join("inbox"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    // The destination carries the original name — never the
    // `{nonce}-` storage prefix.
    assert_eq!(names, vec!["note.txt".to_string()]);

    let res = get_files(&app, &cookie, &csrf, ".luna-trash").await;
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(entries.as_array().unwrap().len(), 0);
}

/// A form that was never responded to has no answers database, but an
/// orphaned one at the destination must refuse its same-drive move:
/// committing would attach those answers to a form they never belonged
/// to. The move fails, the form stays at the source, and the orphan is
/// left exactly as it stood.
#[tokio::test]
async fn moving_a_form_without_answers_refuses_an_orphaned_answers_database() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("inbox")).unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), b"{}").unwrap();
    let (_dir, app) = test_app(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let dest_form = mount.path().join("inbox/rsvp.lunaform");
    let orphan_db = crate::api::forms::responses_db_for(mount.path(), &dest_form).unwrap();
    std::fs::write(&orphan_db, b"orphan answers").unwrap();
    let src_db =
        crate::api::forms::responses_db_for(mount.path(), &mount.path().join("rsvp.lunaform"))
            .unwrap();
    assert!(!src_db.exists(), "the source form was never responded to");

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "photos",
                "from_path": "rsvp.lunaform",
                "to_drive": "photos",
                "to_path": "inbox",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let job: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let job_id = job["id"].as_str().unwrap().to_string();

    let mut state = String::new();
    for _ in 0..200 {
        let res = call(
            &app,
            json_req(
                Method::GET,
                &format!("/api/v1/jobs/{job_id}"),
                "",
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        state = v["state"].as_str().unwrap().to_string();
        if state == "done" || state == "error" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(state, "error", "the occupied destination refuses the move");
    assert!(
        mount.path().join("rsvp.lunaform").is_file(),
        "the form stayed put"
    );
    assert!(!dest_form.exists(), "no form landed beside the orphan");
    assert!(!src_db.exists(), "no answers appeared at the source");
    assert_eq!(std::fs::read(&orphan_db).unwrap(), b"orphan answers");
}

#[tokio::test]
async fn member_actions_follow_trash_origins() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    std::fs::create_dir_all(mount.path().join("secret")).unwrap();
    std::fs::write(mount.path().join("family/a.txt"), b"a").unwrap();
    std::fs::write(mount.path().join("secret/b.txt"), b"b").unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_ALL,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }
    let admin_login = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/auth/login",
            r#"{"username":"max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    let (admin_session, admin_csrf) = auth_cookies(&admin_login);
    let admin_cookie = cookie_header(&admin_session, &admin_csrf);
    let family_trash = delete_path(&app, &admin_cookie, &admin_csrf, "family/a.txt").await;
    let secret_trash = delete_path(&app, &admin_cookie, &admin_csrf, "secret/b.txt").await;

    // Edit rights on the origin carry over: Sam can rename the entry
    // whose origin she could edit…
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/rename",
            &serde_json::json!({"path": family_trash, "new_name": "a2.txt"}).to_string(),
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);

    // …but not the one from a folder she has no grant on.
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/rename",
            &serde_json::json!({"path": secret_trash, "new_name": "b2.txt"}).to_string(),
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
}

/// Grant `user_id` a path-scoped member row on the test "photos" drive.
fn grant_path(dir: &tempfile::TempDir, user_id: &str, path: &str, caps: crate::access::Caps) {
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    crate::db::insert_access_member(
        &conn,
        &crate::db::AccessMemberRow {
            id: uuid::Uuid::new_v4().to_string(),
            subject_kind: crate::access::KIND_PATH.into(),
            drive_id: "photos".into(),
            path: path.into(),
            album_id: String::new(),
            user_id: user_id.into(),
            caps,
            created_by: "test".into(),
        },
    )
    .unwrap();
}

async fn stat_path(
    app: &axum::Router,
    cookie: &str,
    csrf: &str,
    path: &str,
) -> axum::response::Response {
    let mut http = HttpReq::builder()
        .method(Method::GET)
        .uri(format!(
            "/api/v1/drives/photos/files/stat?path={}",
            urlencoding(path)
        ))
        .header("cookie", cookie)
        .header("x-csrf-token", csrf)
        .body(Body::empty())
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    call(app, http).await
}

#[tokio::test]
async fn member_inspect_never_walks_up_to_a_deep_grant() {
    // Sam may read docs/inner only. WebDAV walks the ancestors so she can
    // reach it — the HTTP files API must not: `docs` stays invisible to
    // stat and to listing, and nothing about siblings leaks.
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("docs/inner")).unwrap();
    std::fs::write(mount.path().join("docs/inner/file.pdf"), b"x").unwrap();
    std::fs::write(mount.path().join("docs/sibling.txt"), b"s").unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    grant_path(&dir, &sam_id, "docs/inner", crate::access::CAP_VIEW);

    for path in ["docs", "docs/sibling.txt", "nope/missing.txt"] {
        let res = stat_path(&app, &sam_cookie, &sam_csrf, path).await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN, "stat {path}");
        let res = get_files(&app, &sam_cookie, &sam_csrf, path).await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN, "list {path}");
    }

    // The drive root opens (a member row exists on this drive) but lists
    // nothing — `docs` is only an ancestor of her grant, so it hides.
    let res = get_files(&app, &sam_cookie, &sam_csrf, "").await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert!(entries.as_array().unwrap().is_empty(), "{entries}");

    // The granted folder itself inspects and lists normally.
    let res = stat_path(&app, &sam_cookie, &sam_csrf, "docs/inner").await;
    assert_eq!(res.status(), 200);
    let res = get_files(&app, &sam_cookie, &sam_csrf, "docs/inner").await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let names: Vec<_> = entries
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["name"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(names, vec!["file.pdf".to_string()]);
}

#[tokio::test]
async fn member_file_grant_lists_one_entry() {
    // A grant on a file — same shape the public share page gives guests:
    // listing the file returns the file itself as a single row, while its
    // parent folder stays closed.
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("pics")).unwrap();
    std::fs::write(mount.path().join("pics/a.jpg"), b"jpg").unwrap();
    std::fs::write(mount.path().join("pics/b.jpg"), b"jpg2").unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    grant_path(&dir, &sam_id, "pics/a.jpg", crate::access::CAP_VIEW);

    let res = get_files(&app, &sam_cookie, &sam_csrf, "pics/a.jpg").await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let entries = entries.as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["name"], "a.jpg");

    // The parent is not hers — listing it is forbidden, and stat on the
    // sibling (which exists) answers the same 403 as a missing path.
    let res = get_files(&app, &sam_cookie, &sam_csrf, "pics").await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    let res = stat_path(&app, &sam_cookie, &sam_csrf, "pics/b.jpg").await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    // The drive root opens (she has a row on this drive) but lists no
    // ancestor of her grant — the chain to `a.jpg` stays invisible.
    let res = get_files(&app, &sam_cookie, &sam_csrf, "").await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert!(entries.as_array().unwrap().is_empty(), "{entries}");
}

#[tokio::test]
async fn member_upload_only_grant_is_view_blind() {
    // A drop folder: Sam can save into `drop` but never see what's in it.
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("drop")).unwrap();
    std::fs::write(mount.path().join("drop/secret.txt"), b"s").unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    grant_path(&dir, &sam_id, "drop", crate::access::CAP_UPLOAD);

    // The landing itself resolves (stat works so the UI can anchor on it),
    // but its listing is empty — the upload grant carries no read.
    let res = stat_path(&app, &sam_cookie, &sam_csrf, "drop").await;
    assert_eq!(res.status(), 200);
    let res = get_files(&app, &sam_cookie, &sam_csrf, "drop").await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let entries: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(entries.as_array().unwrap().len(), 0);

    // Children stay closed: stat and content both refuse.
    let res = stat_path(&app, &sam_cookie, &sam_csrf, "drop/secret.txt").await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    let res = call(
        &app,
        json_req(
            Method::GET,
            "/api/v1/drives/photos/files/content?path=drop%2Fsecret.txt",
            "",
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn member_upload_overwrite_needs_edit() {
    // Upload-only members drop new files — replacing an existing one is
    // an edit, even when the client passes overwrite=1.
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("drop")).unwrap();
    std::fs::write(mount.path().join("drop/x.txt"), b"old").unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    grant_path(&dir, &sam_id, "drop", crate::access::CAP_UPLOAD);

    let boundary = "----luna";
    let body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"x.txt\"\r\nContent-Type: text/plain\r\n\r\nnew\r\n--{boundary}--\r\n"
    );
    let mut http = HttpReq::builder()
        .method(Method::POST)
        .uri("/api/v1/drives/photos/files/upload?path=drop&overwrite=1")
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .header("cookie", &sam_cookie)
        .header("x-csrf-token", &sam_csrf)
        .body(Body::from(body))
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, http).await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        std::fs::read(mount.path().join("drop/x.txt")).unwrap(),
        b"old"
    );

    // Same shape with the real grants: a full-access member may replace.
    // (Small uploads buffer through the RAM dirty overlay before the
    // background flush lands them — read back through the API.)
    grant_path(&dir, &sam_id, "docs", crate::access::CAP_ALL);
    std::fs::create_dir_all(mount.path().join("docs")).unwrap();
    std::fs::write(mount.path().join("docs/x.txt"), b"old").unwrap();
    let mut http = HttpReq::builder()
        .method(Method::POST)
        .uri("/api/v1/drives/photos/files/upload?path=docs&overwrite=1")
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .header("cookie", &sam_cookie)
        .header("x-csrf-token", &sam_csrf)
        .body(Body::from(format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"x.txt\"\r\nContent-Type: text/plain\r\n\r\nnew\r\n--{boundary}--\r\n"
        )))
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, http).await;
    assert_eq!(res.status(), 200);
    let res = call(
        &app,
        json_req(
            Method::GET,
            "/api/v1/drives/photos/files/content?path=docs%2Fx.txt",
            "",
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    assert_eq!(&body[..], b"new");
}

#[tokio::test]
async fn multipart_keep_both_saves_beside_the_clash() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("drop")).unwrap();
    std::fs::write(mount.path().join("drop/x.txt"), b"old").unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    grant_path(&dir, &sam_id, "drop", crate::access::CAP_ALL);

    let boundary = "----luna";
    let body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"x.txt\"\r\nContent-Type: text/plain\r\n\r\nnew\r\n--{boundary}--\r\n"
    );
    let upload = |query: &str| {
        let mut http = HttpReq::builder()
            .method(Method::POST)
            .uri(format!(
                "/api/v1/drives/photos/files/upload?path=drop{query}"
            ))
            .header(
                "content-type",
                format!("multipart/form-data; boundary={boundary}"),
            )
            .header("cookie", &sam_cookie)
            .header("x-csrf-token", &sam_csrf)
            .body(Body::from(body.clone()))
            .unwrap();
        http.extensions_mut().insert(ConnectInfo(CLIENT));
        http
    };

    // Without a choice the clash is refused and names what holds it.
    let res = call(&app, upload("")).await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
    let v = body_json(res).await;
    assert_eq!(v["code"], "exists");
    assert_eq!(v["existing_kind"], "file");

    // Keep both saves under the next free name and reports it back.
    let res = call(&app, upload("&keep_both=1")).await;
    assert_eq!(res.status(), 200);
    let v = body_json(res).await;
    assert_eq!(v["name"], "x (1).txt");
    assert_eq!(
        std::fs::read(mount.path().join("drop/x.txt")).unwrap(),
        b"old"
    );
    // Small uploads land in the RAM dirty cache and flush on a blocking
    // task; the content route reads the drive, so wait for the durable file.
    let kept = mount.path().join("drop/x (1).txt");
    for _ in 0..100 {
        if kept.is_file() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(kept.is_file());
    let res = call(
        &app,
        json_req(
            Method::GET,
            &format!(
                "/api/v1/drives/photos/files/content?path={}",
                urlencoding("drop/x (1).txt")
            ),
            "",
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    assert_eq!(&body[..], b"new");
}

#[tokio::test]
async fn member_trash_zip_skips_foreign_origins() {
    // The trash zip mirrors the filtered listing: entries whose origin
    // Sam cannot edit never enter the archive.
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    std::fs::create_dir_all(mount.path().join("secret")).unwrap();
    std::fs::write(mount.path().join("family/a.txt"), b"a").unwrap();
    std::fs::write(mount.path().join("secret/b.txt"), b"b").unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    grant_path(&dir, &sam_id, "family", crate::access::CAP_ALL);

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/auth/login",
            r#"{"username":"max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    let (admin_session, admin_csrf) = auth_cookies(&res);
    let admin_cookie = cookie_header(&admin_session, &admin_csrf);
    delete_path(&app, &admin_cookie, &admin_csrf, "family/a.txt").await;
    delete_path(&app, &admin_cookie, &admin_csrf, "secret/b.txt").await;

    // Download the whole trash root as a zip.
    let res = call(
        &app,
        json_req(
            Method::GET,
            "/api/v1/drives/photos/files/content?path=.luna-trash&download=1",
            "",
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(body)).unwrap();
    let names: Vec<String> = (0..zip.len())
        .map(|i| {
            zip.by_index(i)
                .unwrap()
                .name()
                .expect("ZIP entry name is valid UTF-8")
                .to_string()
        })
        .collect();
    assert!(
        names.iter().any(|n| n.contains("a.txt")),
        "own trashed file is in the zip: {names:?}"
    );
    assert!(
        !names.iter().any(|n| n.contains("b.txt")),
        "foreign trashed file stays out: {names:?}"
    );
}

/// GET helper for endpoints outside `/files` — same cookies, same guard.
async fn get_json(
    app: &axum::Router,
    cookie: &str,
    csrf: &str,
    uri: &str,
) -> (axum::http::StatusCode, serde_json::Value) {
    let mut http = HttpReq::builder()
        .method(Method::GET)
        .uri(uri)
        .header("cookie", cookie)
        .header("x-csrf-token", csrf)
        .body(Body::empty())
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(app, http).await;
    let status = res.status();
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null),
    )
}

#[tokio::test]
async fn member_without_share_cap_can_make_links_but_cannot_add_people() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("docs")).unwrap();
    let (_dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;

    // Full content access on docs/ — but no share capability.
    {
        let conn = crate::db::open(&_dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-docs".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "docs".into(),
                album_id: String::new(),
                user_id: sam_id.clone(),
                caps: crate::access::CAP_ALL,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }

    // Adding people is manage-level: refused without CAP_SHARE.
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/access/members",
            &format!(
                r#"{{"kind":"path","drive_id":"photos","path":"docs","user_id":"{sam_id}","caps":"view"}}"#
            ),
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST); // self-grant

    // Register a second member to share with.
    let (admin_cookie, admin_csrf) = admin_login(&app).await;
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/users",
            r#"{"username":"kim","display_name":"Kim","password":"hunter22hunter1","role":"user"}"#,
            Some(&admin_cookie),
            Some(&admin_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let kim_id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/access/members",
            &format!(
                r#"{{"kind":"path","drive_id":"photos","path":"docs","user_id":"{kim_id}","caps":"view"}}"#
            ),
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    // Write access is enough to make a public link.
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/access/links",
            r#"{"kind":"path","drive_id":"photos","path":"docs","caps":"view"}"#,
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);

    // The people roster requires share rights, while links are visible.
    let (status, subj) = get_json(
        &app,
        &sam_cookie,
        &sam_csrf,
        "/api/v1/access/subject?kind=path&drive_id=photos&path=docs",
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(subj["my_caps"], "full");
    assert!(subj["members"].as_array().unwrap().is_empty());
    assert_eq!(subj["links"].as_array().unwrap().len(), 1);

    // With CAP_SHARE granted, Sam can also add people.
    {
        let conn = crate::db::open(&_dir.path().join("luna.db")).unwrap();
        crate::db::update_access_member_caps(
            &conn,
            "g-docs",
            crate::access::CAP_ALL | crate::access::CAP_SHARE,
        )
        .unwrap();
    }
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/access/members",
            &format!(
                r#"{{"kind":"path","drive_id":"photos","path":"docs","user_id":"{kim_id}","caps":"view"}}"#
            ),
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
}

/// A share created through a VFAT short name stores the long stored
/// name, resolved by identity: the short spelling is no listing
/// name, so a listing-only lookup kept the alias and a later rename
/// through the long name (which retargets grants by exact path)
/// left the alias grant behind. The hard link stands in for the
/// short name on this host -- the kernel resolves both spellings to
/// the one entry -- and the VFAT rules mark the second spelling an
/// alias. Sam's grant must land on the long name at creation and
/// follow the rename to the new name.
#[tokio::test]
async fn share_created_through_vfat_short_name_stores_long_name_and_follows_rename() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("longname.txt"), b"note").unwrap();
    std::fs::hard_link(
        mount.path().join("longname.txt"),
        mount.path().join("LONGNA~1.TXT"),
    )
    .unwrap();
    crate::files::fsrules::force_rules_for_tests(
        mount.path(),
        crate::files::fsrules::FsRules::for_fs("vfat"),
    );
    let (dir, app) = test_app(mount.path());
    let (_sam_cookie, _sam_csrf, sam_id) = admin_and_sam(&app).await;
    let (admin_cookie, admin_csrf) = admin_login(&app).await;

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/access/members",
            &format!(
                r#"{{"kind":"path","drive_id":"photos","path":"LONGNA~1.TXT","user_id":"{sam_id}","caps":"view"}}"#
            ),
            Some(&admin_cookie),
            Some(&admin_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);

    let grant_paths = || {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::list_access_members_for_user(&conn, &sam_id)
            .unwrap()
            .into_iter()
            .map(|row| row.path)
            .collect::<Vec<String>>()
    };
    assert_eq!(
        grant_paths(),
        vec!["longname.txt".to_string()],
        "creation through the short name stores the long stored name"
    );

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/rename",
            r#"{"path":"longname.txt","new_name":"renamed.txt"}"#,
            Some(&admin_cookie),
            Some(&admin_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        std::fs::read(mount.path().join("renamed.txt")).unwrap(),
        b"note"
    );
    assert_eq!(
        grant_paths(),
        vec!["renamed.txt".to_string()],
        "the grant follows the rename through the stored long name"
    );
}

/// The mirror case: a share created through the stored long name
/// must follow a rename that names the source through its VFAT
/// short name. The rename repaths grant rows by exact stored path,
/// so repathing from the request spelling (the short name) would
/// miss the long-name row and strand it at the vacated path. The
/// hard link stands in for the short name on this host, as in the
/// test above.
#[tokio::test]
async fn share_stored_under_long_name_follows_rename_through_vfat_short_name() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("longname.txt"), b"note").unwrap();
    std::fs::hard_link(
        mount.path().join("longname.txt"),
        mount.path().join("LONGNA~1.TXT"),
    )
    .unwrap();
    crate::files::fsrules::force_rules_for_tests(
        mount.path(),
        crate::files::fsrules::FsRules::for_fs("vfat"),
    );
    let (dir, app) = test_app(mount.path());
    let (_sam_cookie, _sam_csrf, sam_id) = admin_and_sam(&app).await;
    let (admin_cookie, admin_csrf) = admin_login(&app).await;

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/access/members",
            &format!(
                r#"{{"kind":"path","drive_id":"photos","path":"longname.txt","user_id":"{sam_id}","caps":"view"}}"#
            ),
            Some(&admin_cookie),
            Some(&admin_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);

    let grant_paths = || {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::list_access_members_for_user(&conn, &sam_id)
            .unwrap()
            .into_iter()
            .map(|row| row.path)
            .collect::<Vec<String>>()
    };
    assert_eq!(
        grant_paths(),
        vec!["longname.txt".to_string()],
        "creation through the long name stores the long stored name"
    );

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/rename",
            r#"{"path":"LONGNA~1.TXT","new_name":"renamed.txt"}"#,
            Some(&admin_cookie),
            Some(&admin_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        std::fs::read(mount.path().join("renamed.txt")).unwrap(),
        b"note"
    );
    assert_eq!(
        grant_paths(),
        vec!["renamed.txt".to_string()],
        "the grant follows the rename through the short name, from the stored long name"
    );
}

/// Renaming a shared folder through a filesystem alias moves the
/// folder on disk, and the private rows under it must repath from
/// the stored logical endpoints. Repathing from the request
/// spelling would leave the descendant rows keyed under the old
/// path while their disk entries moved with the folder. The
/// symlink stands in for the folder's short-name alias on this
/// host, as in the access capture tests.
#[test]
fn a_rename_through_a_folder_alias_repaths_private_descendants() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("longfoldername")).unwrap();
    std::os::unix::fs::symlink(
        mount.path().join("longfoldername"),
        mount.path().join("LONGFO~1"),
    )
    .unwrap();
    crate::files::fsrules::force_rules_for_tests(
        mount.path(),
        crate::files::fsrules::FsRules::for_fs("vfat"),
    );
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::mkdir_as(&conn, "photos", "longfoldername/Mine", Some("alice")).unwrap();
    assert_eq!(
        crate::private::item_at(mount.path(), "longfoldername/Mine").map(|i| i.owner),
        Some("alice".to_string()),
        "the private descendant starts under the stored folder name"
    );

    files::rename(&conn, "photos", "LONGFO~1", "papers").unwrap();

    assert!(mount.path().join("papers").is_dir(), "the folder moved");
    assert_eq!(
        crate::private::item_at(mount.path(), "papers/Mine").map(|i| i.owner),
        Some("alice".to_string()),
        "the private descendant row followed the folder rename through the alias"
    );
    assert!(
        crate::private::item_at(mount.path(), "longfoldername/Mine").is_none(),
        "no private row stayed under the vacated stored path"
    );
    assert!(
        crate::private::children_of(mount.path(), "papers")
            .values()
            .any(|item| item.path == "papers/Mine"),
        "listing the renamed folder finds its private child"
    );
}

/// Renaming a form through its VFAT short name must move its
/// answers and uploads. The short name lacks the `.lunaform`
/// suffix, so deciding companionship from the request leaf would
/// report success while leaving both companions beside the long
/// name. The companion move must use the stored source name and
/// the stored disk path. The hard link stands in for the short
/// name on this host, as in the share tests above; the long entry
/// it leaves behind is that stand-in only.
#[test]
fn a_rename_through_a_vfat_short_name_moves_a_forms_companions() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/surveyform.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    std::fs::hard_link(&form, mount.path().join("forms/SURVEY~1.LUN")).unwrap();
    crate::files::fsrules::force_rules_for_tests(
        mount.path(),
        crate::files::fsrules::FsRules::for_fs("vfat"),
    );
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    let answers = crate::api::forms::responses_db_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"answers").unwrap();
    let uploads = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("note.txt"), b"upload").unwrap();

    files::rename(&conn, "photos", "forms/SURVEY~1.LUN", "poll.lunaform").unwrap();

    let dest_form = mount.path().join("forms/poll.lunaform");
    assert!(
        dest_form.exists(),
        "the form renamed through the short name"
    );
    let dest_answers = crate::api::forms::responses_db_for(mount.path(), &dest_form).unwrap();
    let dest_uploads = crate::api::forms::files_dir_for(mount.path(), &dest_form).unwrap();
    assert_eq!(
        std::fs::read(&dest_answers).unwrap(),
        b"answers",
        "the answers followed the rename through the short name"
    );
    assert_eq!(
        std::fs::read(dest_uploads.join("note.txt")).unwrap(),
        b"upload",
        "the uploads followed the rename through the short name"
    );
    assert!(!answers.exists(), "no answers stayed at the old name");
    assert!(!uploads.exists(), "no uploads stayed at the old name");
}

/// On a `fuseblk` drive the guessed exFAT rules treat two fold-equal
/// names as one, but a POSIX namespace can hold both as distinct
/// hard links to one file. Renaming one onto the other must refuse
/// as an overwrite of a different entry, not take the case-only path
/// and retarget rows onto the twin while both entries stand.
#[test]
fn a_rename_onto_a_fold_equal_hard_link_twin_is_refused() {
    let mount = tempfile::tempdir().unwrap();
    let lower = mount.path().join("photo.jpg");
    let upper = mount.path().join("Photo.jpg");
    std::fs::write(&lower, b"same").unwrap();
    std::fs::hard_link(&lower, &upper).unwrap();
    crate::files::fsrules::force_rules_for_tests(
        mount.path(),
        crate::files::fsrules::FsRules::for_fs("fuseblk"),
    );
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();

    let result = files::rename(&conn, "photos", "photo.jpg", "Photo.jpg");
    assert!(
        result.is_err(),
        "renaming onto the distinct fold-equal twin refuses: {result:?}"
    );
    assert_eq!(std::fs::read(&lower).unwrap(), b"same");
    assert_eq!(std::fs::read(&upper).unwrap(), b"same");
    let mut names: Vec<String> = std::fs::read_dir(mount.path())
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|name| name.eq_ignore_ascii_case("photo.jpg"))
        .collect();
    names.sort();
    assert_eq!(
        names,
        vec!["Photo.jpg".to_string(), "photo.jpg".to_string()],
        "both distinct entries stayed put"
    );
}

/// A rename through an alias whose grant repath then fails must
/// restore the document under its stored long name, the spelling
/// the restored grant and private rows point at, never under the
/// alias spelling the request carried. The symlink stands in for
/// the folder short name on this host, as in the alias tests above.
#[test]
fn a_failed_rename_through_a_folder_alias_restores_the_stored_name() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("longfoldername")).unwrap();
    std::os::unix::fs::symlink(
        mount.path().join("longfoldername"),
        mount.path().join("LONGFO~1"),
    )
    .unwrap();
    crate::files::fsrules::force_rules_for_tests(
        mount.path(),
        crate::files::fsrules::FsRules::for_fs("vfat"),
    );
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::mkdir_as(&conn, "photos", "longfoldername/Mine", Some("alice")).unwrap();
    insert_link_and_fail_its_repath(&conn, "link-alias-rollback", "longfoldername");

    let result = files::rename(&conn, "photos", "LONGFO~1", "papers");
    assert!(
        matches!(result, Err(FilesError::Db(_))),
        "the refused grant repath fails the rename: {result:?}"
    );
    assert!(
        mount.path().join("longfoldername").is_dir(),
        "the folder went back under its stored long name"
    );
    assert!(
        !mount.path().join("papers").exists(),
        "nothing stayed at the new name"
    );
    assert_eq!(
        crate::private::item_at(mount.path(), "longfoldername/Mine").map(|i| i.owner),
        Some("alice".to_string()),
        "the private descendant row went back under the stored name"
    );
    assert!(crate::private::item_at(mount.path(), "papers/Mine").is_none());
    let link = crate::db::get_access_link(&conn, "link-alias-rollback")
        .unwrap()
        .unwrap();
    assert_eq!(
        link.path, "longfoldername",
        "the grant stayed at the stored path"
    );
}

/// On a case-insensitive drive a rename must refuse a destination
/// leaf that folds onto a private sibling: the private item sits on
/// disk under an opaque name, so neither the exact item check nor
/// the disk move can see that the new logical name collides.
#[test]
fn a_rename_onto_a_private_sibling_capitals_variant_is_refused() {
    let mount = tempfile::tempdir().unwrap();
    crate::files::fsrules::force_rules_for_tests(
        mount.path(),
        crate::files::fsrules::FsRules::for_fs("exfat"),
    );
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::mkdir_as(&conn, "photos", "Vault", Some("alice")).unwrap();
    files::create(&conn, "photos", "note.txt").unwrap();

    let result = files::rename(&conn, "photos", "note.txt", "vault");
    assert!(
        result.is_err(),
        "a leaf folding onto the private sibling refuses: {result:?}"
    );
    assert!(
        mount.path().join("note.txt").exists(),
        "the source stayed put"
    );
    assert!(
        !mount.path().join("vault").exists(),
        "no entry was created under the folded spelling"
    );
    assert_eq!(
        crate::private::item_at(mount.path(), "Vault").map(|i| i.owner),
        Some("alice".to_string()),
        "the private sibling is untouched"
    );
}

/// A rename whose new leaf would generate a VFAT short alias
/// answering to a private sibling's logical name must refuse
/// after the rename lands and return the file to its source: the
/// folded-name preflight compares listed names only and cannot
/// see the alias the kernel assigns at rename. The hard link in
/// the destination folder to the source entry stands in for that
/// alias entry on this host, as in the alias tests above, so a
/// raw lookup of the sibling's logical name in the folder
/// resolves to the renamed entry.
#[test]
fn a_rename_whose_generated_alias_answers_to_a_private_name_is_returned() {
    let mount = tempfile::tempdir().unwrap();
    crate::files::fsrules::force_rules_for_tests(
        mount.path(),
        crate::files::fsrules::FsRules::for_fs("vfat"),
    );
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::mkdir_as(&conn, "photos", "LONGPL~1.TXT", Some("alice")).unwrap();
    files::create(&conn, "photos", "note.txt").unwrap();
    std::fs::write(mount.path().join("note.txt"), b"note").unwrap();
    std::fs::hard_link(
        mount.path().join("note.txt"),
        mount.path().join("LONGPL~1.TXT"),
    )
    .unwrap();

    let result = files::rename(&conn, "photos", "note.txt", "longplainname.txt");
    assert!(
        result.is_err(),
        "the generated alias answering to the private sibling refuses: {result:?}"
    );
    assert_eq!(
        std::fs::read(mount.path().join("note.txt")).unwrap(),
        b"note",
        "the file was returned to its source path"
    );
    assert!(
        !mount.path().join("longplainname.txt").exists(),
        "no entry was left under the clashing new name"
    );
    assert_eq!(
        crate::private::item_at(mount.path(), "LONGPL~1.TXT").map(|i| i.owner),
        Some("alice".to_string()),
        "the private sibling is untouched"
    );
}

/// A rename whose form companion, once moved, would generate a
/// VFAT short alias answering to a private sibling's logical name
/// must refuse after the companion move and return the form and
/// its answers to their source paths: the document alias check
/// runs before any companion moves and cannot see the alias the
/// companion destination introduces. The hard link in the folder
/// to the source answers database stands in for that alias entry
/// on this host, so a raw lookup of the sibling's logical name in
/// the folder resolves to the moved companion entry.
#[test]
fn a_rename_whose_companion_alias_answers_to_a_private_name_is_returned() {
    let mount = tempfile::tempdir().unwrap();
    crate::files::fsrules::force_rules_for_tests(
        mount.path(),
        crate::files::fsrules::FsRules::for_fs("vfat"),
    );
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::mkdir_as(&conn, "photos", "RESPON~1.SQL", Some("alice")).unwrap();
    let form = mount.path().join("longformname.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let src_db = crate::api::forms::responses_db_for(mount.path(), &form).unwrap();
    std::fs::write(&src_db, b"answers").unwrap();
    let dest_db = crate::api::forms::responses_db_for(
        mount.path(),
        &mount.path().join("otherformname.lunaform"),
    )
    .unwrap();
    std::fs::hard_link(&src_db, mount.path().join("RESPON~1.SQL")).unwrap();

    let result = files::rename(
        &conn,
        "photos",
        "longformname.lunaform",
        "otherformname.lunaform",
    );
    assert!(
        result.is_err(),
        "the companion alias answering to the private sibling refuses: {result:?}"
    );
    assert_eq!(
        std::fs::read(&form).unwrap(),
        b"{}",
        "the form was returned to its source path"
    );
    assert_eq!(
        std::fs::read(&src_db).unwrap(),
        b"answers",
        "the answers were returned to their source path"
    );
    assert!(
        !mount.path().join("otherformname.lunaform").exists(),
        "no form was left under the clashing new name"
    );
    assert!(
        !dest_db.exists(),
        "no answers were left at the clashing companion destination"
    );
    assert_eq!(
        crate::private::item_at(mount.path(), "RESPON~1.SQL").map(|i| i.owner),
        Some("alice".to_string()),
        "the private sibling is untouched"
    );
}

/// A Trash move or purge carrying a pinned source identity refuses
/// a different entry standing at the resolved path, leaving it
/// standing, and accepts the pinned entry itself. The rename into
/// Trash preserves the entry identity, so the identity pinned
/// before trashing is the one the purge carries.
#[test]
fn a_trash_move_and_purge_refuse_an_entry_that_is_not_the_pinned_one() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::create(&conn, "photos", "note.txt").unwrap();
    std::fs::write(mount.path().join("note.txt"), b"note").unwrap();
    files::create(&conn, "photos", "other.txt").unwrap();
    std::fs::write(mount.path().join("other.txt"), b"other").unwrap();
    let pinned =
        files::entry_identity(&std::fs::symlink_metadata(mount.path().join("note.txt")).unwrap());
    let wrong =
        files::entry_identity(&std::fs::symlink_metadata(mount.path().join("other.txt")).unwrap());

    let refused =
        files::delete_to_trash_expecting_identity(&conn, "photos", "note.txt", Some(wrong));
    assert!(
        refused.is_err(),
        "trashing a different entry than the pinned one refuses: {refused:?}"
    );
    assert_eq!(
        std::fs::read(mount.path().join("note.txt")).unwrap(),
        b"note",
        "the entry was neither trashed nor removed"
    );

    let trashed =
        files::delete_to_trash_expecting_identity(&conn, "photos", "note.txt", Some(pinned))
            .unwrap();
    assert!(
        !mount.path().join("note.txt").exists(),
        "the pinned entry moved to Trash"
    );

    let refused_purge =
        files::purge_trash_expecting_identity(&conn, "photos", &trashed, Some(wrong));
    assert!(
        refused_purge.is_err(),
        "purging a different entry than the pinned one refuses: {refused_purge:?}"
    );
    assert_eq!(
        files::trash_original_path(&conn, "photos", &trashed).unwrap(),
        Some("note.txt".to_string()),
        "the trash entry is still listed after the refused purge"
    );

    files::purge_trash_expecting_identity(&conn, "photos", &trashed, Some(pinned)).unwrap();
    assert_eq!(
        files::trash_original_path(&conn, "photos", &trashed).unwrap(),
        None,
        "the pinned entry was purged from Trash"
    );
}

/// A pinned Trash cleanup must resolve its path without following
/// symlinks: a symlink left at the pinned path and pointing at the
/// pinned entry after that entry moved elsewhere must refuse as a
/// source identity change, leaving the entry where it now lives and
/// the symlink standing, for both the trash move (including through
/// a symlinked folder) and the purge.
#[test]
fn a_pinned_trash_cleanup_refuses_a_symlink_to_the_pinned_entry() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::create(&conn, "photos", "note.txt").unwrap();
    std::fs::write(mount.path().join("note.txt"), b"note").unwrap();
    let pinned =
        files::entry_identity(&std::fs::symlink_metadata(mount.path().join("note.txt")).unwrap());
    std::fs::rename(
        mount.path().join("note.txt"),
        mount.path().join("elsewhere.txt"),
    )
    .unwrap();
    std::os::unix::fs::symlink("elsewhere.txt", mount.path().join("note.txt")).unwrap();

    let refused =
        files::delete_to_trash_expecting_identity(&conn, "photos", "note.txt", Some(pinned))
            .unwrap_err();
    assert!(
        files::source_identity_refused(&refused),
        "a symlink at the pinned path refuses as an identity change: {refused:?}"
    );
    assert_eq!(
        std::fs::read(mount.path().join("elsewhere.txt")).unwrap(),
        b"note",
        "the pinned entry was not moved out of its other location"
    );
    assert!(
        std::fs::symlink_metadata(mount.path().join("note.txt"))
            .unwrap()
            .file_type()
            .is_symlink(),
        "the symlink was left standing"
    );

    std::fs::create_dir_all(mount.path().join("realdir")).unwrap();
    std::fs::write(mount.path().join("realdir/inner.txt"), b"inner").unwrap();
    let pinned_inner = files::entry_identity(
        &std::fs::symlink_metadata(mount.path().join("realdir/inner.txt")).unwrap(),
    );
    std::os::unix::fs::symlink("realdir", mount.path().join("linkdir")).unwrap();
    let refused_inner = files::delete_to_trash_expecting_identity(
        &conn,
        "photos",
        "linkdir/inner.txt",
        Some(pinned_inner),
    )
    .unwrap_err();
    assert!(
        files::source_identity_refused(&refused_inner),
        "a symlinked folder on the pinned path refuses as an identity change: {refused_inner:?}"
    );
    assert_eq!(
        std::fs::read(mount.path().join("realdir/inner.txt")).unwrap(),
        b"inner",
        "the entry behind the symlinked folder was not trashed"
    );

    files::create(&conn, "photos", "purge.txt").unwrap();
    std::fs::write(mount.path().join("purge.txt"), b"purge").unwrap();
    let pinned_purge =
        files::entry_identity(&std::fs::symlink_metadata(mount.path().join("purge.txt")).unwrap());
    let trashed = files::delete_to_trash(&conn, "photos", "purge.txt").unwrap();
    let entry = trashed.rsplit('/').next().unwrap().to_string();
    let trash_dir_name = format!(
        "{}-trash",
        crate::drives::drive_db::prefix_for(mount.path()).unwrap()
    );
    let trash_root = mount.path().join(&trash_dir_name);
    let disk_entry = trash_root.join(&entry);
    std::fs::rename(&disk_entry, mount.path().join("purged-elsewhere.txt")).unwrap();
    std::os::unix::fs::symlink(mount.path().join("purged-elsewhere.txt"), &disk_entry).unwrap();

    let refused_purge =
        files::purge_trash_expecting_identity(&conn, "photos", &trashed, Some(pinned_purge))
            .unwrap_err();
    assert!(
        files::source_identity_refused(&refused_purge),
        "a symlink at the pinned trash entry refuses as an identity change: {refused_purge:?}"
    );
    assert_eq!(
        std::fs::read(mount.path().join("purged-elsewhere.txt")).unwrap(),
        b"purge",
        "the pinned entry was not purged out of its other location"
    );
    assert!(
        std::fs::symlink_metadata(&disk_entry)
            .unwrap()
            .file_type()
            .is_symlink(),
        "the symlink at the trash entry was left standing"
    );
    assert_eq!(
        files::trash_original_path(&conn, "photos", &trashed).unwrap(),
        Some("purge.txt".to_string()),
        "the trash entry is still listed after the refused purge"
    );
}

/// A purge must delete the entry it validated, not whatever stands
/// at the trash path when the deletion starts: a replacement swapped
/// in after validation is quarantined, found to be a different
/// entry, put back at the trash path and left standing, and the
/// purge refuses without touching the entry's trash record.
#[test]
fn a_purge_refuses_a_replacement_swapped_in_after_validation() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::create(&conn, "photos", "victim.txt").unwrap();
    std::fs::write(mount.path().join("victim.txt"), b"victim").unwrap();
    let pinned =
        files::entry_identity(&std::fs::symlink_metadata(mount.path().join("victim.txt")).unwrap());
    let trashed = files::delete_to_trash(&conn, "photos", "victim.txt").unwrap();
    let entry = trashed.rsplit('/').next().unwrap().to_string();
    let trash_dir_name = format!(
        "{}-trash",
        crate::drives::drive_db::prefix_for(mount.path()).unwrap()
    );
    let trash_root = mount.path().join(&trash_dir_name);
    let disk_entry = trash_root.join(&entry);
    let replacement = mount.path().join("replacement.txt");
    std::fs::write(&replacement, b"replacement").unwrap();
    files::register_test_purge_swap(&disk_entry, &replacement);

    let refused =
        files::purge_trash_expecting_identity(&conn, "photos", &trashed, Some(pinned)).unwrap_err();
    assert!(
        files::source_identity_refused(&refused),
        "a replacement swapped in during the purge refuses as an identity change: {refused:?}"
    );
    assert_eq!(
        std::fs::read(&disk_entry).unwrap(),
        b"replacement",
        "the replacement entry was put back and not deleted"
    );
    assert_eq!(
        files::trash_original_path(&conn, "photos", &trashed).unwrap(),
        Some("victim.txt".to_string()),
        "the trash entry is still listed after the refused purge"
    );
    for entry in std::fs::read_dir(&trash_root).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().into_owned();
        assert!(
            !name.contains("-purge-"),
            "no quarantine folder was left in Trash: {name}"
        );
    }
}

/// A pinned entry that moved away, leaving nothing at the pinned
/// path, refuses as a source identity change at resolution time,
/// for both the trash move and the purge: a caller that already
/// retargeted grants must unwind that retarget instead of
/// committing it to a copy whose source cleanup never ran.
#[test]
fn a_pinned_trash_cleanup_refuses_a_missing_entry_as_an_identity_change() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::create(&conn, "photos", "note.txt").unwrap();
    std::fs::write(mount.path().join("note.txt"), b"note").unwrap();
    let pinned =
        files::entry_identity(&std::fs::symlink_metadata(mount.path().join("note.txt")).unwrap());
    std::fs::remove_file(mount.path().join("note.txt")).unwrap();

    let refused =
        files::delete_to_trash_expecting_identity(&conn, "photos", "note.txt", Some(pinned))
            .unwrap_err();
    assert!(
        files::source_identity_refused(&refused),
        "a missing pinned path refuses as an identity change: {refused:?}"
    );

    files::create(&conn, "photos", "purge.txt").unwrap();
    std::fs::write(mount.path().join("purge.txt"), b"purge").unwrap();
    let pinned_purge =
        files::entry_identity(&std::fs::symlink_metadata(mount.path().join("purge.txt")).unwrap());
    let trashed = files::delete_to_trash(&conn, "photos", "purge.txt").unwrap();
    let entry = trashed.rsplit('/').next().unwrap().to_string();
    let trash_dir_name = format!(
        "{}-trash",
        crate::drives::drive_db::prefix_for(mount.path()).unwrap()
    );
    let disk_entry = mount.path().join(&trash_dir_name).join(&entry);
    std::fs::remove_file(&disk_entry).unwrap();

    let refused_purge =
        files::purge_trash_expecting_identity(&conn, "photos", &trashed, Some(pinned_purge))
            .unwrap_err();
    assert!(
        files::source_identity_refused(&refused_purge),
        "a missing pinned trash entry refuses as an identity change: {refused_purge:?}"
    );
}

/// A pinned entry that vanishes between the trash move resolving
/// its path and the final identity check refuses as a source
/// identity change at that final check, and nothing lands in
/// Trash for it.
#[test]
fn a_pinned_trash_move_refuses_when_the_entry_vanishes_before_the_final_check() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::create(&conn, "photos", "note.txt").unwrap();
    std::fs::write(mount.path().join("note.txt"), b"note").unwrap();
    let pinned =
        files::entry_identity(&std::fs::symlink_metadata(mount.path().join("note.txt")).unwrap());
    files::register_test_trash_final_check_removal(&mount.path().join("note.txt"));

    let refused =
        files::delete_to_trash_expecting_identity(&conn, "photos", "note.txt", Some(pinned))
            .unwrap_err();
    assert!(
        files::source_identity_refused(&refused),
        "an entry vanishing before the final check refuses as an identity change: {refused:?}"
    );
    assert!(
        !mount.path().join("note.txt").exists(),
        "nothing was put back at the pinned path"
    );
    let trash_dir_name = format!(
        "{}-trash",
        crate::drives::drive_db::prefix_for(mount.path()).unwrap()
    );
    let trash_root = mount.path().join(&trash_dir_name);
    if let Ok(entries) = std::fs::read_dir(&trash_root) {
        for entry in entries {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            assert!(
                !name.contains("note.txt"),
                "no entry landed in Trash for the vanished pinned entry: {name}"
            );
        }
    }
}

/// A replacement swapped in between the final identity check and
/// the rename into Trash must not be trashed as the pinned entry:
/// the landed identity is verified after the rename, the
/// replacement is put back at the path it was taken from with a
/// no-replace rename, and the pinned cleanup refuses without the
/// replacement receiving the pinned entry's bookkeeping.
#[test]
fn a_pinned_trash_move_refuses_a_replacement_swapped_in_before_the_rename() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::create(&conn, "photos", "note.txt").unwrap();
    std::fs::write(mount.path().join("note.txt"), b"note").unwrap();
    let pinned =
        files::entry_identity(&std::fs::symlink_metadata(mount.path().join("note.txt")).unwrap());
    let replacement = mount.path().join("replacement.txt");
    std::fs::write(&replacement, b"replacement").unwrap();
    files::register_test_trash_rename_swap(&mount.path().join("note.txt"), &replacement);

    let refused =
        files::delete_to_trash_expecting_identity(&conn, "photos", "note.txt", Some(pinned))
            .unwrap_err();
    assert!(
        files::source_identity_refused(&refused),
        "a replacement swapped in before the rename refuses as an identity change: {refused:?}"
    );
    assert_eq!(
        std::fs::read(mount.path().join("note.txt")).unwrap(),
        b"replacement",
        "the replacement entry was put back at its path and not trashed"
    );
    let trash_dir_name = format!(
        "{}-trash",
        crate::drives::drive_db::prefix_for(mount.path()).unwrap()
    );
    let trash_root = mount.path().join(&trash_dir_name);
    if let Ok(entries) = std::fs::read_dir(&trash_root) {
        for entry in entries {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            assert!(
                !name.contains("note.txt"),
                "no entry landed in Trash for the replacement: {name}"
            );
        }
    }
}

/// A purge whose delete fails after quarantine puts the remainder
/// back at its trash path instead of stranding it in the hidden
/// quarantine folder: the entry stays listed in Trash, no
/// quarantine folder is left behind, and a retried purge reaches
/// the entry and removes it.
#[test]
fn a_purge_restores_the_remainder_when_the_quarantined_delete_fails() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::mkdir(&conn, "photos", "folder").unwrap();
    std::fs::write(mount.path().join("folder/inner.txt"), b"inner").unwrap();
    let pinned =
        files::entry_identity(&std::fs::symlink_metadata(mount.path().join("folder")).unwrap());
    let trashed = files::delete_to_trash(&conn, "photos", "folder").unwrap();
    let entry = trashed.rsplit('/').next().unwrap().to_string();
    let trash_dir_name = format!(
        "{}-trash",
        crate::drives::drive_db::prefix_for(mount.path()).unwrap()
    );
    let trash_root = mount.path().join(&trash_dir_name);
    let disk_entry = trash_root.join(&entry);
    files::register_test_purge_delete_failure(&disk_entry);

    let refused =
        files::purge_trash_expecting_identity(&conn, "photos", &trashed, Some(pinned)).unwrap_err();
    assert!(
        !files::source_identity_refused(&refused),
        "a failed delete is not an identity refusal: {refused:?}"
    );
    assert_eq!(
        std::fs::read(disk_entry.join("inner.txt")).unwrap(),
        b"inner",
        "the remainder was put back at the trash path"
    );
    assert_eq!(
        files::trash_original_path(&conn, "photos", &trashed).unwrap(),
        Some("folder".to_string()),
        "the trash entry is still listed after the failed purge"
    );
    for entry in std::fs::read_dir(&trash_root).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().into_owned();
        assert!(
            !name.contains("-purge-"),
            "no quarantine folder was left in Trash: {name}"
        );
    }

    files::purge_trash_expecting_identity(&conn, "photos", &trashed, Some(pinned)).unwrap();
    assert_eq!(
        files::trash_original_path(&conn, "photos", &trashed).unwrap(),
        None,
        "the retried purge reached the restored entry and removed it"
    );
    assert!(!disk_entry.exists(), "the restored entry was purged");
}

/// Renaming a top-level Trash entry through a VFAT short name must keep
/// its generated prefix and retitle its restore origin: deriving the
/// entry prefix and the metadata key from the request spelling misses
/// the metadata stored under the long entry name, so the rename would
/// succeed while the entry restores under its old name. The hard link
/// stands in for the short name on this host, as in the tests above;
/// the long entry it leaves behind is that stand-in only.
#[test]
fn a_trash_rename_through_a_short_name_keeps_its_restore_origin() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("docs")).unwrap();
    std::fs::write(mount.path().join("docs/longname.txt"), b"note").unwrap();
    crate::files::fsrules::force_rules_for_tests(
        mount.path(),
        crate::files::fsrules::FsRules::for_fs("vfat"),
    );
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    let trashed = files::delete_to_trash(&conn, "photos", "docs/longname.txt").unwrap();
    let entry = trashed.rsplit('/').next().unwrap().to_string();
    let trash_dir_name = format!(
        "{}-trash",
        crate::drives::drive_db::prefix_for(mount.path()).unwrap()
    );
    let trash_root = mount.path().join(&trash_dir_name);
    std::fs::hard_link(trash_root.join(&entry), trash_root.join("LONGNA~1.TXT")).unwrap();
    assert_eq!(
        files::trash_original_path(&conn, "photos", &trashed).unwrap(),
        Some("docs/longname.txt".to_string()),
        "the entry starts with its long stored name as its origin"
    );

    files::rename(&conn, "photos", ".luna-trash/LONGNA~1.TXT", "renamed.txt").unwrap();

    let prefix = &entry[..entry.len() - "longname.txt".len()];
    let dest_entry = format!("{prefix}renamed.txt");
    assert_eq!(
        std::fs::read(trash_root.join(&dest_entry)).unwrap(),
        b"note",
        "the entry kept its generated prefix under the new name"
    );
    assert!(
        !trash_root.join("renamed.txt").exists(),
        "no unprefixed entry was created from the short request spelling"
    );
    assert_eq!(
        files::trash_original_path(&conn, "photos", &format!(".luna-trash/{dest_entry}")).unwrap(),
        Some("docs/renamed.txt".to_string()),
        "the restore origin retitled with the rename through the short name"
    );
}

#[tokio::test]
async fn summary_space_follows_view_grants() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = crate::db::open(&_dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_UPLOAD,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }

    // Upload-only: the drive is reachable for drop-offs, but capacity —
    // drive metadata — is not.
    let (status, summary) = get_json(
        &app,
        &sam_cookie,
        &sam_csrf,
        "/api/v1/drives/photos/summary",
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(summary["mounted"], true);
    assert!(summary["total_bytes"].is_null());
    assert!(summary["free_bytes"].is_null());
    assert!(summary["used_bytes"].is_null());

    // Any view-bearing grant on the drive earns the storage readout.
    {
        let conn = crate::db::open(&_dir.path().join("luna.db")).unwrap();
        crate::db::update_access_member_caps(
            &conn,
            "g1",
            crate::access::CAP_VIEW | crate::access::CAP_UPLOAD,
        )
        .unwrap();
    }
    let (status, summary) = get_json(
        &app,
        &sam_cookie,
        &sam_csrf,
        "/api/v1/drives/photos/summary",
    )
    .await;
    assert_eq!(status, 200);
    assert!(summary["total_bytes"].is_number());
    assert!(summary["free_bytes"].is_number());
}

#[tokio::test]
async fn summary_counts_and_shortcuts_include_the_callers_private_folders() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("Docs")).unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: String::new(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_ALL,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/mkdir",
            r#"{"path":"Vault","private":true}"#,
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);

    // Sam's own private folder counts and shows up as a shortcut, under
    // its real name — not hidden behind its `.luna-…` disk name.
    let (status, summary) = get_json(
        &app,
        &sam_cookie,
        &sam_csrf,
        "/api/v1/drives/photos/summary",
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(summary["folders"], 2, "{summary}");
    assert_eq!(summary["shortcuts"], serde_json::json!(["Docs", "Vault"]));
}

#[tokio::test]
async fn recents_reflect_renames_without_duplicates_and_prune_deletes() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, app) = test_app(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;

    // 1. Create a file whiteboard.excalidraw on the photos drive
    let file_path = mount.path().join("whiteboard.excalidraw");
    std::fs::write(&file_path, b"drawing").unwrap();

    // 2. Record it in recents
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/me/recents",
            &serde_json::to_string(&serde_json::json!({
                "driveId": "photos",
                "path": "whiteboard.excalidraw",
                "kind": "file"
            }))
            .unwrap(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);

    // 3. GET /api/v1/me/recents returns whiteboard.excalidraw
    let (status, recents) = get_json(&app, &cookie, &csrf, "/api/v1/me/recents").await;
    assert_eq!(status, 200);
    let list = recents.as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["path"], "whiteboard.excalidraw");

    // 4. Rename whiteboard.excalidraw to 67.excalidraw via Luna API
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/rename",
            &serde_json::to_string(&serde_json::json!({
                "path": "whiteboard.excalidraw",
                "new_name": "67.excalidraw"
            }))
            .unwrap(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);

    // 5. User accesses 67.excalidraw (simulating navigation)
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/me/recents",
            &serde_json::to_string(&serde_json::json!({
                "driveId": "photos",
                "path": "67.excalidraw",
                "kind": "file"
            }))
            .unwrap(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);

    // 6. GET /api/v1/me/recents: expects 67.excalidraw and NO duplicates
    let (status, recents) = get_json(&app, &cookie, &csrf, "/api/v1/me/recents").await;
    assert_eq!(status, 200);
    let list = recents.as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["path"], "67.excalidraw");

    // 7. Delete 67.excalidraw to trash
    let res = call(
        &app,
        json_req(
            Method::DELETE,
            "/api/v1/drives/photos/files?path=67.excalidraw",
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);

    // 8. GET /api/v1/me/recents: 67.excalidraw should NOT be shown
    let (status, recents) = get_json(&app, &cookie, &csrf, "/api/v1/me/recents").await;
    assert_eq!(status, 200);
    let list = recents.as_array().unwrap();
    assert_eq!(list.len(), 0);

    // 9. Create another file and delete it on disk directly (out-of-band)
    let ghost_path = mount.path().join("ghost.txt");
    std::fs::write(&ghost_path, b"ghost").unwrap();
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/me/recents",
            &serde_json::to_string(&serde_json::json!({
                "driveId": "photos",
                "path": "ghost.txt",
                "kind": "file"
            }))
            .unwrap(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    // Delete directly on disk
    std::fs::remove_file(&ghost_path).unwrap();
    // GET /api/v1/me/recents detects it is missing and prunes it
    let (status, recents) = get_json(&app, &cookie, &csrf, "/api/v1/me/recents").await;
    assert_eq!(status, 200);
    assert_eq!(recents.as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn recents_check_drive_entries() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, app) = test_app(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let post = |drive: &str| {
        json_req(
            Method::POST,
            "/api/v1/me/recents",
            &serde_json::to_string(&serde_json::json!({ "driveId": drive, "path": "" })).unwrap(),
            Some(&cookie),
            Some(&csrf),
        )
    };
    // A drive that doesn't exist is refused, not stored.
    let res = call(&app, post("no-such-drive")).await;
    assert_eq!(res.status(), 404);
    // A real drive is stored and listed as a drive.
    let res = call(&app, post("photos")).await;
    assert_eq!(res.status(), 200);
    let (_, recents) = get_json(&app, &cookie, &csrf, "/api/v1/me/recents").await;
    let list = recents.as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["kind"], "drive");
}

async fn trash_one(app: &axum::Router, cookie: &str, csrf: &str, name: &str) -> String {
    delete_path(app, cookie, csrf, name).await
}

fn status_of(res: &axum::response::Response) -> u16 {
    res.status().as_u16()
}

#[tokio::test]
async fn two_restores_of_one_trash_item_have_one_winner() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("a.txt"), b"x").unwrap();
    let (_dir, app) = test_app(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let trashed = trash_one(&app, &cookie, &csrf, "a.txt").await;
    let restore = |dest: &str| {
        json_req(
            Method::POST,
            "/api/v1/drives/photos/files/restore",
            &format!(r#"{{"path":"{trashed}","dest":"{dest}"}}"#),
            Some(&cookie),
            Some(&csrf),
        )
    };
    let (one, two) = tokio::join!(
        call(&app, restore("first.txt")),
        call(&app, restore("second.txt"))
    );
    let ok = [status_of(&one), status_of(&two)]
        .iter()
        .filter(|s| **s == 200)
        .count();
    assert_eq!(ok, 1, "exactly one restore wins");
    let landed = ["first.txt", "second.txt"]
        .iter()
        .filter(|n| mount.path().join(n).is_file())
        .count();
    assert_eq!(landed, 1, "the item exists in exactly one place");
}

#[tokio::test]
async fn request_paths_land_in_the_one_canonical_form() {
    // `a//b` and `a/./b` are the same item REST, the listing index and
    // grants all see; `..` and `\` are refused at the door rather than
    // reinterpreted as separators.
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("docs")).unwrap();
    std::fs::write(mount.path().join("docs/note.txt"), b"hi").unwrap();
    let (_dir, app) = test_app(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;

    for path in ["docs//note.txt", "docs/./note.txt"] {
        let res = call(
            &app,
            json_req(
                Method::GET,
                &format!(
                    "/api/v1/drives/photos/files/stat?path={}",
                    urlencoding(path)
                ),
                "",
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        assert_eq!(res.status(), 200, "{path}");
    }
    // `..` is refused, not walked.
    for encoded in ["docs%2F..%2Fnote.txt", "docs%5Cnote.txt"] {
        let res = call(
            &app,
            json_req(
                Method::GET,
                &format!("/api/v1/drives/photos/files/stat?path={encoded}"),
                "",
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        assert_eq!(res.status(), 400, "{encoded} must be refused");
    }
    // The raw on-disk trash name is not a readable path — the
    // `.luna-trash` alias is the only spelling that reaches trash.
    let prefix = crate::drives::drive_db::prefix_for(mount.path()).unwrap();
    let res = call(
        &app,
        json_req(
            Method::GET,
            &format!("/api/v1/drives/photos/files?path={prefix}-trash"),
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert!(
        res.status() == 400 || res.status() == 404,
        "raw trash root must not list, got {}",
        res.status()
    );
}

#[tokio::test]
async fn a_purge_waits_for_the_drive_lock_while_reads_carry_on() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("a.txt"), b"x").unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let trashed = trash_one(&app, &cookie, &csrf, "a.txt").await;

    // Someone else is changing this drive.
    let guard = state.db.drive_lock("photos").lock_owned().await;
    let purge = tokio::spawn({
        let app = app.clone();
        let (cookie, csrf) = (cookie.clone(), csrf.clone());
        async move {
            call(
                &app,
                json_req(
                    Method::POST,
                    "/api/v1/drives/photos/files/purge",
                    &format!(r#"{{"path":"{trashed}"}}"#),
                    Some(&cookie),
                    Some(&csrf),
                ),
            )
            .await
        }
    });
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(!purge.is_finished(), "the purge queues behind the lock");

    // The database lock is free, so listings still answer.
    let listing = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        get_files(&app, &cookie, &csrf, ""),
    )
    .await
    .expect("a listing is not stuck behind a purge");
    assert_eq!(listing.status(), 200);

    drop(guard);
    let res = tokio::time::timeout(std::time::Duration::from_secs(5), purge)
        .await
        .expect("the purge runs once the lock frees")
        .unwrap();
    assert_eq!(res.status(), 200);
}

/// A daemon can stop after the rename but before `finish_delete_receipt`. The
/// replay must read the destination recorded before the move and recognise the
/// landed entry, rather than trashing a same-size replacement at the old path.
#[tokio::test]
async fn a_receipt_with_a_landed_entry_replays_without_a_second_delete() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let op = "op-crash-window";
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    let prefix = files::trash_entry_prefix(op);

    // Seed the receipt the way the first DELETE does, then move the file
    // without completing it: the daemon stopped between the rename and the
    // completion, so a replay must not delete a replacement at the old path.
    let planned = {
        let conn = state.db.lock().unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        let planned = files::planned_trash_path(&conn, "photos", "photo.jpg", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &user.id,
            "photos",
            "photo.jpg",
            Some(1200),
            &planned,
            &snapshot,
        )
        .unwrap();
        let receipt = crate::db::get_delete_receipt(&conn, op).unwrap().unwrap();
        assert!(!receipt.completed);
        assert_eq!(receipt.trash_path, planned);
        files::delete_to_trash_prefixed(&conn, "photos", "photo.jpg", Some(&prefix)).unwrap();
        planned
    };
    assert!(
        files::trash_entry_exists(&state.db.lock().unwrap(), "photos", "photo.jpg", &planned)
            .unwrap(),
        "the rename landed before the crash"
    );

    // Another client puts a replacement of the same size at the original path.
    std::fs::write(mount.path().join("photo.jpg"), vec![b'b'; 1200]).unwrap();

    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(replay.status(), 200);
    let bytes = axum::body::to_bytes(replay.into_body(), 1 << 20)
        .await
        .unwrap();
    let answer: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(answer["receipt"], "completed");
    assert_eq!(answer["trash_path"], planned);
    assert!(
        mount.path().join("photo.jpg").exists(),
        "the replacement must survive the replay"
    );
    let receipt = crate::db::get_delete_receipt(&state.db.lock().unwrap(), op)
        .unwrap()
        .unwrap();
    assert!(receipt.completed);
}

/// A daemon can also stop BEFORE the rename, leaving an incomplete receipt
/// with no entry in Trash. If another client then puts a replacement of the
/// same size at the original path, the retry must refuse: resuming would
/// overwrite the saved snapshot and trash the replacement.
#[tokio::test]
async fn an_incomplete_receipt_never_adopts_a_replacement_at_the_original_path() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let op = "op-stopped-before-rename";
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    let prefix = files::trash_entry_prefix(op);

    let (planned, original_identity) = {
        let conn = state.db.lock().unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        let planned = files::planned_trash_path(&conn, "photos", "photo.jpg", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
        let identity = snapshot.source_identity().unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &user.id,
            "photos",
            "photo.jpg",
            Some(1200),
            &planned,
            &snapshot,
        )
        .unwrap();
        (planned, identity)
    };
    assert!(
        !files::trash_entry_exists(&state.db.lock().unwrap(), "photos", "photo.jpg", &planned)
            .unwrap(),
        "the first move never reached the rename"
    );

    // Remove before writing so the replacement gets a different inode even
    // though its name and size are identical.
    std::fs::remove_file(&source).unwrap();
    std::fs::write(&source, vec![b'b'; 1200]).unwrap();
    assert_ne!(
        files::entry_identity(&std::fs::symlink_metadata(&source).unwrap()),
        original_identity
    );

    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::CONFLICT);
    assert_eq!(std::fs::read(&source).unwrap(), vec![b'b'; 1200]);

    let conn = state.db.lock().unwrap();
    let receipt = crate::db::get_delete_receipt(&conn, op).unwrap().unwrap();
    assert!(!receipt.completed, "the receipt is left untouched");
    assert_eq!(receipt.trash_path, planned);
    assert_eq!(receipt.snapshot.source_identity(), Some(original_identity));
    assert!(!files::trash_entry_exists(&conn, "photos", "photo.jpg", &planned).unwrap());
}

/// A same-size replacement written into the original inode can keep the very
/// same device/inode pair — an in-place rewrite does, and a filesystem may
/// reuse the number after an unlink. Only the bytes captured in the receipt
/// can tell the two apart, so a replay must refuse this one instead of
/// resuming a delete against the replacement.
#[tokio::test]
async fn an_incomplete_receipt_refuses_a_same_inode_replacement_with_new_bytes() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    // Hold the original inode open through the write below. The replacement
    // therefore cannot hide the bug by picking up a different inode number:
    // dev+ino match, and only the content fingerprint can reject it.
    let held = std::fs::File::open(&source).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let op = "op-same-inode-replacement";
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    let prefix = files::trash_entry_prefix(op);

    let (planned, original) = {
        let conn = state.db.lock().unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        let planned = files::planned_trash_path(&conn, "photos", "photo.jpg", &prefix).unwrap();
        // The locked snapshot never hashes bytes: seed the receipt with a
        // fingerprint read outside the mutex.
        let proof = files::source_content_at(&source).unwrap().unwrap();
        let snapshot =
            files::trash_move_snapshot_with_content(&conn, "photos", "photo.jpg", Some(&proof))
                .unwrap();
        let identity = snapshot.source_identity().unwrap();
        let hash = snapshot.source_hash.clone().unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &user.id,
            "photos",
            "photo.jpg",
            Some(1200),
            &planned,
            &snapshot,
        )
        .unwrap();
        assert_eq!(snapshot.source_size, Some(1200));
        (planned, (identity, hash))
    };

    // Truncate in place: no unlink, so the inode number cannot change. The
    // bytes change, which is the only remaining proof this is a replacement.
    std::fs::write(&source, vec![b'b'; 1200]).unwrap();
    let now_proof = files::source_content_at(&source).unwrap().unwrap();
    let now = files::trash_move_snapshot_with_content(
        &state.db.lock().unwrap(),
        "photos",
        "photo.jpg",
        Some(&now_proof),
    )
    .unwrap();
    assert_eq!(now.source_identity(), Some(original.0));
    assert_ne!(now.source_hash.as_deref(), Some(original.1.as_str()));

    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::CONFLICT);
    assert_eq!(std::fs::read(&source).unwrap(), vec![b'b'; 1200]);

    let conn = state.db.lock().unwrap();
    let receipt = crate::db::get_delete_receipt(&conn, op).unwrap().unwrap();
    assert!(!receipt.completed, "the receipt is left untouched");
    assert_eq!(receipt.trash_path, planned);
    assert!(!files::trash_entry_exists(&conn, "photos", "photo.jpg", &planned).unwrap());
    drop(held);
}

/// Once the rename landed, the receipt answers a replay on its own: the move
/// may have revoked the member's Write grant, but there is nothing left at the
/// original path for them to change.
#[tokio::test]
async fn a_landed_receipt_settles_after_the_write_grant_is_revoked() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let (dir, app, state) = test_app_with_state(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    grant_path(&dir, &sam_id, "photo.jpg", crate::access::CAP_ALL);
    let op = "op-landed-no-grant";
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    let prefix = files::trash_entry_prefix(op);
    let planned = {
        let conn = state.db.lock().unwrap();
        let planned = files::planned_trash_path(&conn, "photos", "photo.jpg", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &sam_id,
            "photos",
            "photo.jpg",
            Some(1200),
            &planned,
            &snapshot,
        )
        .unwrap();
        files::delete_to_trash_prefixed(&conn, "photos", "photo.jpg", Some(&prefix)).unwrap();
        planned
    };
    // Another client's file now holds the original path. The replay must
    // report the landed entry instead of trashing that file.
    std::fs::write(&source, vec![b'b'; 1200]).unwrap();
    state
        .db
        .lock()
        .unwrap()
        .execute_batch("DELETE FROM access_members")
        .unwrap();

    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&sam_cookie), Some(&sam_csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::OK);
    let answer = body_json(replay).await;
    assert_eq!(answer["receipt"], "completed");
    assert_eq!(answer["trash_path"], planned);
    assert_eq!(std::fs::read(&source).unwrap(), vec![b'b'; 1200]);
}

/// A receipt that stopped before the rename has no landed entry to reconcile.
/// Resuming it reads and moves the original, so the caller needs Write even
/// though the operation id is theirs.
#[tokio::test]
async fn an_unlanded_receipt_needs_write_on_replay() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let (dir, app, state) = test_app_with_state(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    grant_path(&dir, &sam_id, "photo.jpg", crate::access::CAP_ALL);
    let op = "op-unlanded-no-grant";
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    let prefix = files::trash_entry_prefix(op);
    let planned = {
        let conn = state.db.lock().unwrap();
        let planned = files::planned_trash_path(&conn, "photos", "photo.jpg", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &sam_id,
            "photos",
            "photo.jpg",
            Some(1200),
            &planned,
            &snapshot,
        )
        .unwrap();
        planned
    };
    state
        .db
        .lock()
        .unwrap()
        .execute_batch("DELETE FROM access_members")
        .unwrap();

    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&sam_cookie), Some(&sam_csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::FORBIDDEN);
    assert_eq!(std::fs::read(&source).unwrap(), vec![b'a'; 1200]);
    let conn = state.db.lock().unwrap();
    let receipt = crate::db::get_delete_receipt(&conn, op).unwrap().unwrap();
    assert!(!receipt.completed);
    assert_eq!(receipt.trash_path, planned);
}

/// A replay that reconciles a landed move must not look up the source first:
/// with no replacement at the original path, that lookup would answer 404
/// after the rename already succeeded.
#[tokio::test]
async fn a_landed_receipt_replays_when_the_source_is_gone() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let op = "op-source-gone";
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    let prefix = files::trash_entry_prefix(op);
    let planned = {
        let conn = state.db.lock().unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        let planned = files::planned_trash_path(&conn, "photos", "photo.jpg", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &user.id,
            "photos",
            "photo.jpg",
            Some(1200),
            &planned,
            &snapshot,
        )
        .unwrap();
        files::delete_to_trash_prefixed(&conn, "photos", "photo.jpg", Some(&prefix)).unwrap();
        planned
    };
    assert!(!mount.path().join("photo.jpg").exists());

    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::OK);
    let answer = body_json(replay).await;
    assert_eq!(answer["receipt"], "completed");
    assert_eq!(answer["trash_path"], planned);
}

/// A same-length rewrite keeps dev, inode and length but changes mtime and
/// ctime. An unlocked proof taken before it must not seed a snapshot or pass
/// revalidation under the database lock.
#[test]
fn a_same_length_rewrite_invalidates_an_unlocked_proof() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let proof = files::source_content_at(&source).unwrap().unwrap();
    std::fs::write(&source, vec![b'b'; 1200]).unwrap();
    let meta = std::fs::symlink_metadata(&source).unwrap();
    assert_eq!(files::entry_identity(&meta), (proof.dev, proof.ino));
    assert_eq!(meta.len(), proof.size);
    assert!(!files::source_content_still_matches(&source, &proof));

    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    assert!(
        files::trash_move_snapshot_with_content(&conn, "photos", "photo.jpg", Some(&proof))
            .is_err(),
        "a stale proof must not seed the receipt snapshot"
    );
}

/// The HTTP path checks for a source without a proof under the database lock.
/// It needs that answer to request a fresh unlocked proof instead of hashing
/// a regular file while every other database request waits.
#[test]
fn a_regular_source_without_a_proof_asks_for_one() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let conn = state.db.lock().unwrap();
    assert!(files::source_needs_proof(&conn, "photos", "photo.jpg").unwrap());
    std::fs::remove_file(&source).unwrap();
    assert!(!files::source_needs_proof(&conn, "photos", "photo.jpg").unwrap());
}

/// A destination already taken by an earlier delete makes the rename choose a
/// suffixed entry. An incomplete receipt seeded with the first candidate must
/// not treat that unrelated entry as proof of this move: replay verifies the
/// source file's identity before completing, then the real move follows the
/// suffix. A fixed clock prefix keeps the collision independent of the second
/// this test happens to run in.
#[tokio::test]
async fn a_collision_lands_on_the_entry_the_receipt_records() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let op = "op-collision";
    files::set_test_trash_nonce(op, 1_710_000_000);
    let prefix = files::trash_entry_prefix(op);
    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let first_entry = format!("{prefix}-photo.jpg");
    // Same size as the photo: only filesystem identity can tell them apart.
    std::fs::write(trash.join(&first_entry), vec![b'x'; 1200]).unwrap();

    // Seed the receipt as a daemon that stopped before the rename would: it
    // names the first candidate, which is already occupied by an unrelated
    // same-size entry, and the move has not happened yet.
    let planned = format!(".luna-trash/{first_entry}");
    {
        let conn = state.db.lock().unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &user.id,
            "photos",
            "photo.jpg",
            Some(1200),
            &planned,
            &snapshot,
        )
        .unwrap();
        assert!(
            !crate::db::get_delete_receipt(&conn, op)
                .unwrap()
                .unwrap()
                .completed
        );
        // The occupancy probe alone is not enough: identity must reject it.
        assert!(files::trash_entry_exists(&conn, "photos", "photo.jpg", &planned).unwrap());
        assert!(
            !files::trash_entry_matches(&conn, "photos", "photo.jpg", &planned, op, &snapshot,)
                .unwrap(),
            "the occupied first candidate is a different file, even at the same size"
        );
    }

    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    let first = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(first.status(), 200);
    let bytes = axum::body::to_bytes(first.into_body(), 1 << 20)
        .await
        .unwrap();
    let moved: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let trash_path = moved["trash_path"].as_str().unwrap().to_string();
    assert_eq!(trash_path, format!(".luna-trash/{prefix}-1-photo.jpg"));

    // The unrelated entry kept its own bytes and provenance; the receipt follows
    // the suffixed entry this operation actually wrote.
    assert_eq!(
        std::fs::read(trash.join(&first_entry)).unwrap(),
        vec![b'x'; 1200]
    );
    assert_eq!(
        std::fs::read(trash.join(format!("{prefix}-1-photo.jpg"))).unwrap(),
        vec![b'a'; 1200]
    );
    assert!(
        !files::trash_meta_map(mount.path())
            .get(&first_entry)
            .is_some_and(|meta| meta.original_path == "photo.jpg"),
        "the unrelated entry's provenance must not be overwritten"
    );
    let receipt = crate::db::get_delete_receipt(&state.db.lock().unwrap(), op)
        .unwrap()
        .unwrap();
    assert!(receipt.completed);
    assert_eq!(receipt.trash_path, trash_path);
    files::clear_test_trash_nonce(op);
}

/// The GET a client uses to reconcile a lost answer must not report a stale
/// `completed: false` when the entry is already in Trash. A Member who lost the
/// grant on the original path cannot settle it with a stat or a Trash listing.
#[tokio::test]
async fn a_receipt_get_settles_a_landed_move_on_the_first_probe() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let op = "op-get-crash";
    let prefix = files::trash_entry_prefix(op);
    let planned = {
        let conn = state.db.lock().unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        let planned = files::planned_trash_path(&conn, "photos", "photo.jpg", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &user.id,
            "photos",
            "photo.jpg",
            Some(1200),
            &planned,
            &snapshot,
        )
        .unwrap();
        files::delete_to_trash_prefixed(&conn, "photos", "photo.jpg", Some(&prefix)).unwrap();
        planned
    };
    // The row was never marked complete, as after a crash following the rename.
    {
        let conn = state.db.lock().unwrap();
        assert!(
            !crate::db::get_delete_receipt(&conn, op)
                .unwrap()
                .unwrap()
                .completed
        );
    }

    let res = call(
        &app,
        json_req(
            Method::GET,
            &format!("/api/v1/drives/photos/files/delete-receipt?op={op}"),
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let receipt: serde_json::Value = body_json(res).await;
    assert_eq!(receipt["completed"], true);
    assert_eq!(receipt["path"], "photo.jpg");
    assert_eq!(receipt["trash_path"], planned);
    assert!(
        crate::db::get_delete_receipt(&state.db.lock().unwrap(), op)
            .unwrap()
            .unwrap()
            .completed
    );
}

/// A private item that lands under its opaque disk name before its row is
/// repathed must be repaired by replay, and only then may the receipt be
/// completed. Otherwise the row stays at the old path and the trash provenance
/// is missing, making the entry visible to an Admin.
#[tokio::test]
async fn replay_repairs_a_private_item_before_completing_the_receipt() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    let (_dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    grant_path(&_dir, &sam_id, "family", crate::access::CAP_ALL);
    assert_eq!(
        call(
            &app,
            json_req(
                Method::POST,
                "/api/v1/drives/photos/files/mkdir",
                r#"{"path":"family/Vault","private":true}"#,
                Some(&sam_cookie),
                Some(&sam_csrf),
            ),
        )
        .await
        .status(),
        200
    );

    let op = "op-private-crash";
    let prefix = files::trash_entry_prefix(op);
    let planned = {
        let conn = crate::db::open(&_dir.path().join("luna.db")).unwrap();
        let planned = files::planned_trash_path(&conn, "photos", "family/Vault", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "family/Vault").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &sam_id,
            "photos",
            "family/Vault",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        planned
    };
    // Crash immediately after the rename: the folder is on disk under its
    // opaque name, but its private row and trash metadata are untouched.
    let entry = planned.strip_prefix(".luna-trash/").unwrap().to_string();
    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let leaf = crate::private::disk_leaf(mount.path(), "family/Vault").unwrap();
    files::rename_noreplace(&mount.path().join("family").join(&leaf), &trash.join(&leaf)).unwrap();
    assert!(crate::private::item_at(mount.path(), "family/Vault").is_some());

    // The replay probe must see the landed private entry, repair it, and only
    // then mark the receipt complete.
    let res = call(
        &app,
        json_req(
            Method::GET,
            &format!("/api/v1/drives/photos/files/delete-receipt?op={op}"),
            "",
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let receipt: serde_json::Value = body_json(res).await;
    assert_eq!(receipt["completed"], true);
    let conn = crate::db::open(&_dir.path().join("luna.db")).unwrap();
    assert!(
        crate::db::get_delete_receipt(&conn, op)
            .unwrap()
            .unwrap()
            .completed
    );
    assert!(crate::private::item_at(mount.path(), "family/Vault").is_none());
    let new_rel = format!("{}/{entry}", layout.trash_name());
    assert_eq!(
        crate::private::item_at(mount.path(), &new_rel)
            .unwrap()
            .owner,
        sam_id
    );
    let metas = files::trash_meta_map(mount.path());
    assert_eq!(metas.get(&entry).unwrap().private_owner, sam_id);
    assert_eq!(metas.get(&entry).unwrap().private_path, "family/Vault");
    assert_eq!(metas.get(&entry).unwrap().original_path, "family/Vault");
}

/// A private form's answers sidecar is named after the item's opaque disk
/// name. A replay that repaths the private row before resolving that old disk
/// path looks in the wrong place and leaves the answers orphaned.
#[tokio::test]
async fn replay_moves_a_private_forms_answers_with_the_repaired_item() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;

    // A private form file: its disk name is opaque, and its answers DB sits
    // beside it under that same opaque name.
    let item = crate::private::create(mount.path(), "family/rsvp.lunaform", &sam_id).unwrap();
    let form = mount.path().join(crate::private::disk_rel(
        mount.path(),
        "family/rsvp.lunaform",
    ));
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"answers").unwrap();

    let op = "op-private-form-crash";
    let prefix = files::trash_entry_prefix(op);
    let planned = {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let planned =
            files::planned_trash_path(&conn, "photos", "family/rsvp.lunaform", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "family/rsvp.lunaform").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &sam_id,
            "photos",
            "family/rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        planned
    };
    let entry = planned.strip_prefix(".luna-trash/").unwrap().to_string();
    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let leaf = crate::private::disk_leaf(mount.path(), "family/rsvp.lunaform").unwrap();
    files::rename_noreplace(&form, &trash.join(&leaf)).unwrap();
    // Crash here: the form is on disk in Trash, but its row and its answers
    // sidecar are still at the original path.
    assert!(answers.exists());
    assert!(crate::private::item_at(mount.path(), "family/rsvp.lunaform").is_some());

    let res = call(
        &app,
        json_req(
            Method::GET,
            &format!("/api/v1/drives/photos/files/delete-receipt?op={op}"),
            "",
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let receipt: serde_json::Value = body_json(res).await;
    assert_eq!(receipt["completed"], true);

    let new_rel = format!("{}/{entry}", layout.trash_name());
    assert_eq!(
        crate::private::item_at(mount.path(), &new_rel).unwrap().id,
        item.id
    );
    let moved = trash.join(format!("{leaf}.responses.sqlite"));
    assert!(moved.exists(), "the answers followed the repaired item");
    assert!(!answers.exists(), "the old opaque sidecar is gone");
}

/// A crash can land after the private row was repathed but before the form's
/// answers sidecar followed it. The old logical path no longer translates to
/// the opaque disk name then, so replay must relocate the sidecar from the
/// disk path the receipt captured before the rename.
#[tokio::test]
async fn replay_moves_answers_after_the_private_row_was_already_repathed() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;

    let item = crate::private::create(mount.path(), "family/rsvp.lunaform", &sam_id).unwrap();
    let recorded_disk_path = crate::private::disk_rel(mount.path(), "family/rsvp.lunaform");
    assert!(recorded_disk_path.contains(".luna-"));
    let form = mount.path().join(&recorded_disk_path);
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"answers").unwrap();

    let op = "op-answers-after-repath";
    let prefix = files::trash_entry_prefix(op);
    let planned = {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let planned =
            files::planned_trash_path(&conn, "photos", "family/rsvp.lunaform", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "family/rsvp.lunaform").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &sam_id,
            "photos",
            "family/rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        planned
    };
    let entry = planned.strip_prefix(".luna-trash/").unwrap().to_string();
    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let leaf = crate::private::disk_leaf(mount.path(), "family/rsvp.lunaform").unwrap();
    files::rename_noreplace(&form, &trash.join(&leaf)).unwrap();

    // Crash point: only the private row moved. The receipt is still incomplete
    // and its old logical path has lost the opaque mapping to this form.
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    assert_eq!(
        crate::db::get_delete_receipt(&conn, op)
            .unwrap()
            .unwrap()
            .snapshot
            .source_disk_path,
        recorded_disk_path
    );
    let new_rel = format!("{}/{entry}", layout.trash_name());
    crate::private::repath(mount.path(), "family/rsvp.lunaform", &new_rel).unwrap();
    assert!(crate::private::item_at(mount.path(), "family/rsvp.lunaform").is_none());
    assert!(answers.exists());
    let moved = trash.join(format!("{leaf}.responses.sqlite"));
    assert!(!moved.exists());

    let res = call(
        &app,
        json_req(
            Method::GET,
            &format!("/api/v1/drives/photos/files/delete-receipt?op={op}"),
            "",
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let receipt: serde_json::Value = body_json(res).await;
    assert_eq!(receipt["completed"], true);

    assert_eq!(
        crate::private::item_at(mount.path(), &new_rel).unwrap().id,
        item.id
    );
    assert!(moved.exists(), "the answers followed the repaired item");
    assert!(!answers.exists(), "the old opaque sidecar is gone");
}

/// A bookkeeping failure after the rename must not roll the file back. By then
/// the private row and the form's answers have already moved, so restoring
/// only the file would strand both and leave the receipt pointing at an entry
/// that no longer exists. Replay repairs the records and completes once.
#[tokio::test]
async fn a_failed_bookkeeping_keeps_the_rename_for_receipt_repair() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;

    let item = crate::private::create(mount.path(), "family/rsvp.lunaform", &sam_id).unwrap();
    let recorded_disk_path = crate::private::disk_rel(mount.path(), "family/rsvp.lunaform");
    let form = mount.path().join(&recorded_disk_path);
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"answers").unwrap();
    let leaf = crate::private::disk_leaf(mount.path(), "family/rsvp.lunaform").unwrap();

    let op = "op-bookkeeping-fails";
    files::set_test_trash_nonce(op, 1_710_000_000);
    let prefix = files::trash_entry_prefix(op);
    let entry = format!("{prefix}-rsvp.lunaform");
    let planned = {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let planned =
            files::planned_trash_path(&conn, "photos", "family/rsvp.lunaform", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "family/rsvp.lunaform").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &sam_id,
            "photos",
            "family/rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        planned
    };

    // Stop after the row and sidecar moved, before provenance was written.
    files::fail_test_trash_bookkeeping(&entry);
    let uri = format!("/api/v1/drives/photos/files?path=family%2Frsvp.lunaform&op={op}");
    let res = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&sam_cookie), Some(&sam_csrf)),
    )
    .await;
    files::clear_test_trash_bookkeeping();
    assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);

    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    let landed = trash.join(&leaf);
    assert!(landed.exists(), "the landed file is kept for repair");
    assert!(!form.exists(), "the original path is gone");
    let new_rel = format!("{}/{entry}", layout.trash_name());
    assert_eq!(
        crate::private::item_at(mount.path(), &new_rel).unwrap().id,
        item.id
    );
    let moved = trash.join(format!("{leaf}.responses.sqlite"));
    assert!(moved.exists(), "the answers moved with the private row");
    assert!(!answers.exists());
    // Provenance is written before the rename, so a failure in the rest of
    // the bookkeeping cannot leave an entry an Admin would take for unowned.
    let meta = files::trash_meta_map(mount.path());
    let meta = meta.get(&entry).expect("provenance landed with the rename");
    assert_eq!(meta.original_path, "family/rsvp.lunaform");
    assert_eq!(meta.private_owner, sam_id);
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    assert!(
        !crate::db::get_delete_receipt(&conn, op)
            .unwrap()
            .unwrap()
            .completed
    );
    drop(conn);

    let receipt_uri = format!("/api/v1/drives/photos/files/delete-receipt?op={op}");
    let res = call(
        &app,
        json_req(
            Method::GET,
            &receipt_uri,
            "",
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let receipt: serde_json::Value = body_json(res).await;
    assert_eq!(receipt["completed"], true);
    assert_eq!(receipt["trash_path"], planned);
    let metas = files::trash_meta_map(mount.path());
    assert_eq!(
        metas.get(&entry).unwrap().original_path,
        "family/rsvp.lunaform"
    );
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    assert!(
        crate::db::get_delete_receipt(&conn, op)
            .unwrap()
            .unwrap()
            .completed
    );
    drop(conn);

    // A second replay is a no-op: the landed entry was not renamed again.
    let res = call(
        &app,
        json_req(
            Method::GET,
            &receipt_uri,
            "",
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let names: Vec<String> = std::fs::read_dir(&trash)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names.iter().filter(|name| *name == &entry).count(), 1);
}

/// A replacement private form gets a new opaque disk name. Replay must move
/// the original answers from the path the receipt captured, even though the
/// replacement now occupies the logical path.
#[tokio::test]
async fn replay_moves_answers_when_a_replacement_owns_the_logical_path() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;

    let item = crate::private::create(mount.path(), "family/rsvp.lunaform", &sam_id).unwrap();
    let recorded_disk_path = crate::private::disk_rel(mount.path(), "family/rsvp.lunaform");
    let form = mount.path().join(&recorded_disk_path);
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"original answers").unwrap();
    let leaf = crate::private::disk_leaf(mount.path(), "family/rsvp.lunaform").unwrap();

    let op = "op-answers-with-replacement";
    files::set_test_trash_nonce(op, 1_710_000_001);
    let prefix = files::trash_entry_prefix(op);
    let planned = {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let planned =
            files::planned_trash_path(&conn, "photos", "family/rsvp.lunaform", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "family/rsvp.lunaform").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &sam_id,
            "photos",
            "family/rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        planned
    };
    let entry = planned.strip_prefix(".luna-trash/").unwrap().to_string();
    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    files::rename_noreplace(&form, &trash.join(&leaf)).unwrap();
    let new_rel = format!("{}/{entry}", layout.trash_name());
    crate::private::repath(mount.path(), "family/rsvp.lunaform", &new_rel).unwrap();
    assert!(
        answers.exists(),
        "the crash left the original sidecar behind"
    );

    // A replacement form takes the same real name and a new opaque disk name.
    let replacement =
        crate::private::create(mount.path(), "family/rsvp.lunaform", &sam_id).unwrap();
    assert_ne!(replacement.id, item.id);
    let replacement_disk = crate::private::disk_rel(mount.path(), "family/rsvp.lunaform");
    assert_ne!(replacement_disk, recorded_disk_path);
    let replacement_file = mount.path().join(&replacement_disk);
    std::fs::write(&replacement_file, b"{}").unwrap();
    let replacement_answers =
        crate::api::forms::responses_file_for(mount.path(), &replacement_file).unwrap();
    std::fs::write(&replacement_answers, b"replacement answers").unwrap();

    let res = call(
        &app,
        json_req(
            Method::GET,
            &format!("/api/v1/drives/photos/files/delete-receipt?op={op}"),
            "",
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let receipt: serde_json::Value = body_json(res).await;
    assert_eq!(receipt["completed"], true);

    let moved = trash.join(format!("{leaf}.responses.sqlite"));
    assert!(
        moved.exists(),
        "the original answers followed the repaired item"
    );
    assert!(!answers.exists(), "the old opaque sidecar is gone");
    assert!(
        replacement_answers.exists(),
        "the replacement keeps its own answers"
    );
    assert_eq!(
        crate::private::item_at(mount.path(), "family/rsvp.lunaform")
            .unwrap()
            .id,
        replacement.id
    );
}

/// A transient read failure on a regular file must not degrade its identity to
/// device/inode alone: the delete is refused before any receipt or rename.
#[tokio::test]
async fn an_unreadable_regular_file_is_refused_instead_of_inode_only_replay() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;

    let _fingerprint_guard = files::fail_test_fingerprint(&source);
    let res = call(
        &app,
        json_req(
            Method::DELETE,
            "/api/v1/drives/photos/files?path=photo.jpg&op=op-unreadable",
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(std::fs::read(&source).unwrap(), vec![b'a'; 1200]);
    let conn = state.db.lock().unwrap();
    assert!(
        crate::db::get_delete_receipt(&conn, "op-unreadable")
            .unwrap()
            .is_none()
    );
}

/// A replacement private folder at the original path must keep its own row and
/// its own grant when an interrupted move's receipt is replayed. Repair is
/// scoped to the item the receipt captured, not to whatever path it recorded.
#[tokio::test]
async fn replaying_a_private_move_leaves_a_replacements_row_and_grant_alone() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    let (dir, app) = test_app(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    grant_path(&dir, &sam_id, "family", crate::access::CAP_ALL);
    let mkdir_body = r#"{"path":"family/Vault","private":true}"#;
    assert_eq!(
        call(
            &app,
            json_req(
                Method::POST,
                "/api/v1/drives/photos/files/mkdir",
                mkdir_body,
                Some(&sam_cookie),
                Some(&sam_csrf),
            ),
        )
        .await
        .status(),
        200
    );
    grant_path(&dir, &sam_id, "family/Vault", crate::access::CAP_VIEW);
    let original_private_id = crate::private::item_at(mount.path(), "family/Vault")
        .unwrap()
        .id;

    let op = "op-private-replacement";
    let prefix = files::trash_entry_prefix(op);
    let planned = {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let planned = files::planned_trash_path(&conn, "photos", "family/Vault", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "family/Vault").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &sam_id,
            "photos",
            "family/Vault",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        planned
    };
    let entry = planned.strip_prefix(".luna-trash/").unwrap().to_string();
    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let leaf = crate::private::disk_leaf(mount.path(), "family/Vault").unwrap();
    files::rename_noreplace(&mount.path().join("family").join(&leaf), &trash.join(&leaf)).unwrap();
    // The first move's row and grants were repaired before the crash, but the
    // receipt was never completed.
    files::finish_trash_move(
        &crate::db::open(&dir.path().join("luna.db")).unwrap(),
        "photos",
        "family/Vault",
        &planned,
    )
    .unwrap();

    // Somebody creates a NEW private folder at the freed path, with its own
    // grant. Neither may be touched by the old receipt's replay.
    assert_eq!(
        call(
            &app,
            json_req(
                Method::POST,
                "/api/v1/drives/photos/files/mkdir",
                mkdir_body,
                Some(&sam_cookie),
                Some(&sam_csrf),
            ),
        )
        .await
        .status(),
        200
    );
    grant_path(&dir, &sam_id, "family/Vault", crate::access::CAP_VIEW);
    let replacement = crate::private::item_at(mount.path(), "family/Vault").unwrap();
    assert_ne!(replacement.id, original_private_id);

    let res = call(
        &app,
        json_req(
            Method::GET,
            &format!("/api/v1/drives/photos/files/delete-receipt?op={op}"),
            "",
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let receipt: serde_json::Value = body_json(res).await;
    assert_eq!(receipt["completed"], true);

    let after = crate::private::item_at(mount.path(), "family/Vault").unwrap();
    assert_eq!(after.id, replacement.id);
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    let grants: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM access_members WHERE subject_kind = ?1 AND drive_id = ?2 AND path = ?3",
            rusqlite::params![crate::access::KIND_PATH, "photos", "family/Vault"],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(grants, 1, "the replacement's grant must survive the replay");
    assert_eq!(
        files::trash_meta_map(mount.path())
            .get(&entry)
            .unwrap()
            .original_path,
        "family/Vault"
    );
}

/// A retry carrying an operation id past the receipt window must be refused
/// rather than turning into a fresh delete of a same-size replacement.
#[tokio::test]
async fn an_expired_receipt_refuses_the_delete_instead_of_reusing_the_path() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let op = "op-expired";
    {
        let conn = state.db.lock().unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        crate::db::begin_delete_receipt(
            &conn,
            op,
            &user.id,
            "photos",
            "photo.jpg",
            Some(1200),
            ".luna-trash/op-expired-photo.jpg",
        )
        .unwrap();
        conn.execute(
            "UPDATE delete_receipts SET created_at = ?1 WHERE op_id = ?2",
            rusqlite::params![crate::db::now_unix() - 25 * 3600, op],
        )
        .unwrap();
    }

    let res = call(
        &app,
        json_req(
            Method::DELETE,
            &format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200"),
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
    assert!(mount.path().join("photo.jpg").exists());
}

/// A late retry whose receipt row is missing still carries a timestamp-prefixed
/// id, so the daemon must refuse that id rather than treating the miss as a
/// fresh delete of a replacement at the path.
#[tokio::test]
async fn a_pruned_receipt_refuses_an_expired_operation_id() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let old_ms = crate::db::now_unix().saturating_mul(1000) - 25 * 3600 * 1000;
    let op = format!("{old_ms}-pruned-op");
    assert!(crate::db::operation_id_expired(&op));
    {
        let conn = state.db.lock().unwrap();
        assert!(crate::db::get_delete_receipt(&conn, &op).unwrap().is_none());
    }

    let res = call(
        &app,
        json_req(
            Method::DELETE,
            &format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200"),
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
    assert!(mount.path().join("photo.jpg").exists());
}

/// An operation id that carries no timestamp has no other way to age: its
/// tombstone must stay forever. A retry months later still gets a refusal
/// instead of a fresh delete of whatever now occupies the original path.
#[tokio::test]
async fn an_old_untimestamped_receipt_still_refuses_a_replay() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let op = "op-no-timestamp";
    {
        let conn = state.db.lock().unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        crate::db::begin_delete_receipt(
            &conn,
            op,
            &user.id,
            "photos",
            "photo.jpg",
            Some(1200),
            ".luna-trash/old-photo.jpg",
        )
        .unwrap();
        conn.execute(
            "UPDATE delete_receipts SET created_at = ?1 WHERE op_id = ?2",
            rusqlite::params![crate::db::now_unix() - 31 * 24 * 3600, op],
        )
        .unwrap();
        let receipt = crate::db::get_delete_receipt(&conn, op).unwrap().unwrap();
        assert!(receipt.expired());
    }

    let res = call(
        &app,
        json_req(
            Method::DELETE,
            &format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200"),
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
    assert!(mount.path().join("photo.jpg").exists());
}

/// Records the successful `GET .../files/delete-receipt` shape for the web
/// contract fixture. A full `./ci run -p luna` writes that fixture; this test
/// also pins the response a client uses to reconcile a lost delete answer. A
/// completed receipt must answer without hashing the landed entry, even when
/// that entry can no longer be read.
#[tokio::test]
async fn a_completed_delete_receipt_answers_a_get() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("receipt.txt"), b"hi").unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;

    let deleted = call(
        &app,
        json_req(
            Method::DELETE,
            "/api/v1/drives/photos/files?path=receipt.txt&op=op-contract-receipt",
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(deleted.status(), 200);
    let bytes = axum::body::to_bytes(deleted.into_body(), 1 << 20)
        .await
        .unwrap();
    let moved: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let trash_path = moved["trash_path"].as_str().unwrap().to_string();
    let landing = {
        let conn = state.db.lock().unwrap();
        files::trash_entry_disk_path(&conn, "photos", "receipt.txt", &trash_path)
            .unwrap()
            .unwrap()
    };
    let _fingerprint_guard = files::fail_test_fingerprint(&landing);

    let res = call(
        &app,
        json_req(
            Method::GET,
            "/api/v1/drives/photos/files/delete-receipt?op=op-contract-receipt",
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let receipt: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(receipt["completed"], true);
    assert_eq!(receipt["path"], "receipt.txt");
    assert_eq!(receipt["trash_path"], trash_path);
}

/// A delete with no receipt has no replay to repair a move whose bookkeeping
/// failed. The rename and every record it carried are rolled back together so
/// a retry starts from the original path instead of an orphaned Trash entry.
#[tokio::test]
async fn a_no_receipt_bookkeeping_failure_rolls_back_the_move() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (_cookie, _csrf, sam_id) = admin_and_sam(&app).await;
    let item = crate::private::create(mount.path(), "family/secret.txt", &sam_id).unwrap();
    let disk = crate::private::disk_rel(mount.path(), "family/secret.txt");
    let original = mount.path().join(&disk);
    std::fs::write(&original, b"secret").unwrap();

    let prefix = "1710000123-42";
    let entry = format!("{prefix}-secret.txt");
    files::fail_test_trash_bookkeeping(&entry);
    let result = {
        let conn = state.db.lock().unwrap();
        files::delete_to_trash_prefixed(&conn, "photos", "family/secret.txt", Some(&prefix))
    };
    files::clear_test_trash_bookkeeping();
    assert!(result.is_err(), "the later bookkeeping failure is reported");

    assert!(original.exists(), "the file is back at its original path");
    assert_eq!(std::fs::read(&original).unwrap(), b"secret");
    assert_eq!(
        crate::private::item_at(mount.path(), "family/secret.txt")
            .unwrap()
            .id,
        item.id,
        "the private row moved back with the file"
    );
    let metas = files::trash_meta_map(mount.path());
    assert!(
        metas.get(&entry).is_none(),
        "no provenance remains for an entry that is no longer in Trash"
    );

    // The coherent state lets a retry delete the same file again.
    let retried = {
        let conn = state.db.lock().unwrap();
        files::delete_to_trash_prefixed(&conn, "photos", "family/secret.txt", Some(&prefix))
    };
    assert!(retried.is_ok(), "the retry starts from the original path");
    assert!(!original.exists(), "the file moved on the retry");
}

#[test]
fn source_disk_path_refuses_a_symlink_outside_the_drive() {
    let mount = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret.txt"), b"secret").unwrap();
    std::os::unix::fs::symlink(outside.path(), mount.path().join("escape")).unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    assert!(
        files::source_disk_path(&conn, "photos", "escape/secret.txt").is_err(),
        "the proof read must use the same confined resolver as the move"
    );
}

/// A regular file that appears after the HTTP path's unlocked proof check
/// must not be hashed while the database mutex is held. The locked snapshot
/// carries no bytes; the caller collects a proof outside the lock instead.
#[test]
fn a_locked_snapshot_never_hashes_a_regular_file() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let _fingerprint_guard = files::fail_test_fingerprint(&source);
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    // The failing hash hook proves no bytes were read on this path.
    let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
    assert!(snapshot.source_content().is_none());
    assert!(snapshot.source_identity().is_some());
}

/// An ordinary form has the same disk path before and after the rename, so an
/// empty original path is what proves the recorded answers sidecar is ours.
#[test]
fn a_repair_moves_answers_for_an_ordinary_form() {
    let mount = tempfile::tempdir().unwrap();
    // The answers path is derived from the drive layout, so the fixture must
    // adopt the drive before it can be resolved.
    let (dir, _app, _state) = test_app_with_state(mount.path());
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"answers").unwrap();

    let op = "op-ordinary-sidecar";
    files::set_test_trash_nonce(op, 1_710_000_400);
    let prefix = files::trash_entry_prefix(op);
    let entry = format!("{prefix}-rsvp.lunaform");
    let planned = format!(".luna-trash/{entry}");
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    let snapshot = files::trash_move_snapshot(&conn, "photos", "forms/rsvp.lunaform").unwrap();
    assert_eq!(
        snapshot.source_disk_path,
        crate::private::disk_rel(mount.path(), "forms/rsvp.lunaform")
    );
    crate::db::begin_delete_receipt_with_snapshot(
        &conn,
        op,
        "u1",
        "photos",
        "forms/rsvp.lunaform",
        None,
        &planned,
        &snapshot,
    )
    .unwrap();

    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    files::rename_noreplace(&form, &trash.join(&entry)).unwrap();
    files::repair_trash_move(
        &conn,
        "photos",
        "forms/rsvp.lunaform",
        &planned,
        op,
        &snapshot,
    )
    .unwrap();
    files::clear_test_trash_nonce(op);

    let moved = crate::api::forms::responses_db_for(mount.path(), &trash.join(&entry)).unwrap();
    assert!(moved.exists(), "the sidecar followed the ordinary form");
    assert!(!answers.exists());
}

/// A sidecar that cannot follow the form must keep the receipt repairable.
/// Reporting the failure here is what stops a replay from settling while the
/// answers are still stranded at the original path.
#[test]
fn a_stranded_answers_sidecar_keeps_the_receipt_repairable() {
    let mount = tempfile::tempdir().unwrap();
    let (dir, _app, _state) = test_app_with_state(mount.path());
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"answers").unwrap();

    let op = "op-stranded-sidecar";
    files::set_test_trash_nonce(op, 1_710_000_500);
    let prefix = files::trash_entry_prefix(op);
    let entry = format!("{prefix}-rsvp.lunaform");
    let planned = format!(".luna-trash/{entry}");
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    let snapshot = files::trash_move_snapshot(&conn, "photos", "forms/rsvp.lunaform").unwrap();
    crate::db::begin_delete_receipt_with_snapshot(
        &conn,
        op,
        "u1",
        "photos",
        "forms/rsvp.lunaform",
        None,
        &planned,
        &snapshot,
    )
    .unwrap();

    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let landed = trash.join(&entry);
    files::rename_noreplace(&form, &landed).unwrap();
    // Occupy the destination so the sidecar cannot move.
    let moved = crate::api::forms::responses_db_for(mount.path(), &landed).unwrap();
    std::fs::write(&moved, b"unrelated").unwrap();

    assert!(
        files::repair_trash_move(
            &conn,
            "photos",
            "forms/rsvp.lunaform",
            &planned,
            op,
            &snapshot
        )
        .is_err(),
        "a stranded sidecar must fail the repair"
    );
    assert!(
        answers.exists(),
        "the answers are still at the original path"
    );
    assert!(
        !crate::db::get_delete_receipt(&conn, op)
            .unwrap()
            .unwrap()
            .completed,
        "the replay that settles the receipt owns completion, not the repair"
    );

    // The same receipt can be repaired once the destination is free.
    std::fs::remove_file(&moved).unwrap();
    files::repair_trash_move(
        &conn,
        "photos",
        "forms/rsvp.lunaform",
        &planned,
        op,
        &snapshot,
    )
    .unwrap();
    assert!(!answers.exists());
    assert!(moved.exists());
    files::clear_test_trash_nonce(op);
}

/// The outside CAP_EDIT check runs before the unlocked source hash. A grant
/// revoked during that read must not authorize the rename: the commit lock
/// rechecks Write after receipt reconciliation.
#[tokio::test]
async fn a_grant_revoked_during_the_source_read_cannot_move_the_file() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let (dir, app, state) = test_app_with_state(mount.path());
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    grant_path(&dir, &sam_id, "photo.jpg", crate::access::CAP_ALL);
    let op = "op-revoked-while-reading";
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    {
        let conn = state.db.lock().unwrap();
        let planned =
            files::planned_trash_path(&conn, "photos", "photo.jpg", &files::trash_entry_prefix(op))
                .unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &sam_id,
            "photos",
            "photo.jpg",
            Some(1200),
            &planned,
            &snapshot,
        )
        .unwrap();
    }
    revoke_grants_during_source_read(&dir.path().join("luna.db"), &sam_id);
    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&sam_cookie), Some(&sam_csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::FORBIDDEN);
    assert_eq!(std::fs::read(&source).unwrap(), vec![b'a'; 1200]);
    clear_revoke_during_source_read();
}

/// An ordinary Files delete carries no receipt and needs no byte proof, so an
/// unreadable regular file must still move to Trash.
#[tokio::test]
async fn an_ordinary_delete_does_not_hash_an_unreadable_file() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let _fingerprint_guard = files::fail_test_fingerprint(&source);
    let (_dir, app, _state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let res = call(
        &app,
        json_req(
            Method::DELETE,
            "/api/v1/drives/photos/files?path=photo.jpg",
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(!source.exists(), "the file moved to Trash");
}

/// A form's uploads folder must follow its file just like the answers
/// database: a destination already taken keeps the receipt repairable.
#[test]
fn a_stranded_form_files_folder_keeps_the_receipt_repairable() {
    let mount = tempfile::tempdir().unwrap();
    let (dir, _app, _state) = test_app_with_state(mount.path());
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let uploads = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("a.txt"), b"uploaded").unwrap();

    let op = "op-stranded-uploads";
    files::set_test_trash_nonce(op, 1_710_000_600);
    let prefix = files::trash_entry_prefix(op);
    let entry = format!("{prefix}-rsvp.lunaform");
    let planned = format!(".luna-trash/{entry}");
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    let snapshot = files::trash_move_snapshot(&conn, "photos", "forms/rsvp.lunaform").unwrap();
    crate::db::begin_delete_receipt_with_snapshot(
        &conn,
        op,
        "u1",
        "photos",
        "forms/rsvp.lunaform",
        None,
        &planned,
        &snapshot,
    )
    .unwrap();

    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let landed = trash.join(&entry);
    files::rename_noreplace(&form, &landed).unwrap();
    let moved_uploads = crate::api::forms::files_dir_for(mount.path(), &landed).unwrap();
    std::fs::create_dir_all(&moved_uploads).unwrap();

    assert!(
        files::repair_trash_move(
            &conn,
            "photos",
            "forms/rsvp.lunaform",
            &planned,
            op,
            &snapshot
        )
        .is_err(),
        "stranded uploads must fail the repair"
    );
    assert!(uploads.exists());
    assert_eq!(std::fs::read(uploads.join("a.txt")).unwrap(), b"uploaded");
    files::clear_test_trash_nonce(op);
}

/// Repair of a landed receipt skips the normal delete's post-move cleanup.
/// With the original path vacant it must still drop the photo row, the
/// favorite and the album ref left behind by the indexer.
#[tokio::test]
async fn a_landed_receipt_repair_clears_photo_and_album_rows() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("one.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let op = "op-landed-photo-cleanup";
    let uri = format!("/api/v1/drives/photos/files?path=one.jpg&op={op}&size=1200");
    let prefix = files::trash_entry_prefix(op);
    {
        let conn = state.db.lock().unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        let planned = files::planned_trash_path(&conn, "photos", "one.jpg", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "one.jpg").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &user.id,
            "photos",
            "one.jpg",
            Some(1200),
            &planned,
            &snapshot,
        )
        .unwrap();
        files::delete_to_trash_prefixed(&conn, "photos", "one.jpg", Some(&prefix)).unwrap();
    }
    {
        let conn = crate::photos::open_drive_db(mount.path()).unwrap();
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, taken_at, kind) VALUES ('one.jpg', 'one.jpg', 1200, 1, 1, 'image')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO favorites (user_id, path, created_at) VALUES ('u1', 'one.jpg', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO albums (id, owner_user_id, name, created_at) VALUES ('trip', 'u1', 'Trip', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at) VALUES ('trip', 'photos', 'one.jpg', 1)",
            [],
        )
        .unwrap();
    }
    assert!(!source.exists());

    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::OK);
    assert_eq!(body_json(replay).await["receipt"], "completed");

    let conn = crate::photos::open_drive_db(mount.path()).unwrap();
    let photos: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM photos WHERE path = 'one.jpg'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(photos, 0, "the trashed photo must leave the index");
    let favorites: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM favorites WHERE path = 'one.jpg'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(favorites, 0);
    let refs: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE drive_id = 'photos' AND path = 'one.jpg'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(refs, 0, "the trashed photo must leave the album");
}

/// The identity token captured from a listed photo row lets lunad verify that
/// the file at the path is still the one the selection was made from.
#[tokio::test]
async fn a_matching_photo_identity_allows_the_delete() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let stamp = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1);
    std::fs::File::options()
        .write(true)
        .open(&source)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    let proof = files::source_content_at(&source).unwrap().unwrap();
    let generation = files::photo_generation(&proof);
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = crate::photos::open_drive_db(mount.path()).unwrap();
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, taken_at, kind, generation) VALUES ('photo.jpg', 'photo.jpg', 1200, 1, 1, 'image', ?1)",
            rusqlite::params![generation],
        )
        .unwrap();
    }
    let token = {
        let conn = state.db.lock().unwrap();
        files::photo_index_identity(&conn, "photos", "photo.jpg")
            .unwrap()
            .unwrap()
            .0
    };
    let uri = format!(
        "/api/v1/drives/photos/files?path=photo.jpg&size=1200&ident={}&generation={}",
        token.replace('\0', "%00"),
        generation
    );
    let uncaptured = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(
        uncaptured.status(),
        StatusCode::CONFLICT,
        "a token with no captured identity cannot prove the selection"
    );
    assert!(source.exists());
    {
        let conn = state.db.lock().unwrap();
        files::capture_photo_identity(&conn, "photos", "photo.jpg", &token, &proof).unwrap();
    }
    let res = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(!source.exists(), "the listed photo moved to Trash");
}

/// A same-size file written at a listed photo's path must not inherit a stale
/// selection: the token from the old row no longer names that file.
#[tokio::test]
async fn a_stale_photo_identity_refuses_a_same_size_replacement() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let stamp = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1);
    std::fs::File::options()
        .write(true)
        .open(&source)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = crate::photos::open_drive_db(mount.path()).unwrap();
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, taken_at, kind) VALUES ('photo.jpg', 'photo.jpg', 1200, 1, 1, 'image')",
            [],
        )
        .unwrap();
    }
    let token = {
        let conn = state.db.lock().unwrap();
        files::photo_index_identity(&conn, "photos", "photo.jpg")
            .unwrap()
            .unwrap()
            .0
    };
    // Another client puts a same-size replacement at the listed path.
    std::fs::write(&source, vec![b'b'; 1200]).unwrap();
    let later = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(2);
    std::fs::File::options()
        .write(true)
        .open(&source)
        .unwrap()
        .set_modified(later)
        .unwrap();
    let uri = format!(
        "/api/v1/drives/photos/files?path=photo.jpg&size=1200&ident={}",
        token.replace('\0', "%00")
    );
    let res = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
    assert_eq!(
        std::fs::read(&source).unwrap(),
        vec![b'b'; 1200],
        "the replacement survives"
    );
}

/// A capture taken while the listed row was fresh still names the original
/// entry after a same-size, same-second rewrite. The whole-second mtime cannot
/// tell them apart; the recorded content and change times can.
#[tokio::test]
async fn a_same_second_replacement_cannot_reuse_a_captured_photo_identity() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let stamp = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1);
    std::fs::File::options()
        .write(true)
        .open(&source)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    let proof = files::source_content_at(&source).unwrap().unwrap();
    let generation = files::photo_generation(&proof);
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = crate::photos::open_drive_db(mount.path()).unwrap();
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, taken_at, kind, generation) VALUES ('photo.jpg', 'photo.jpg', 1200, 1, 1, 'image', ?1)",
            rusqlite::params![generation],
        )
        .unwrap();
    }
    let token = {
        let conn = state.db.lock().unwrap();
        files::photo_index_identity(&conn, "photos", "photo.jpg")
            .unwrap()
            .unwrap()
            .0
    };
    {
        let conn = state.db.lock().unwrap();
        files::capture_photo_identity(&conn, "photos", "photo.jpg", &token, &proof).unwrap();
    }
    // Another client replaces the bytes but restores the very same second.
    std::fs::write(&source, vec![b'b'; 1200]).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&source)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    assert_eq!(
        {
            let conn = state.db.lock().unwrap();
            files::photo_index_identity(&conn, "photos", "photo.jpg")
                .unwrap()
                .unwrap()
                .1
        },
        1,
        "the whole-second mtime still matches the listed row"
    );

    let uri = format!(
        "/api/v1/drives/photos/files?path=photo.jpg&size=1200&ident={}&generation={}",
        token.replace('\0', "%00"),
        generation
    );
    let res = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
    assert_eq!(std::fs::read(&source).unwrap(), vec![b'b'; 1200]);
}

/// A receipt must stay incomplete until photo, favorite and album cleanup has
/// succeeded. A failed cleanup leaves the index row for the replay to remove.
#[tokio::test]
async fn a_failed_photo_cleanup_leaves_the_receipt_incomplete() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = crate::photos::open_drive_db(mount.path()).unwrap();
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, taken_at, kind) VALUES ('photo.jpg', 'photo.jpg', 1200, 1, 1, 'image')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO favorites (user_id, path, created_at) VALUES ('u1', 'photo.jpg', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO albums (id, owner_user_id, name, created_at) VALUES ('trip', 'u1', 'Trip', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at) VALUES ('trip', 'photos', 'photo.jpg', 1)",
            [],
        )
        .unwrap();
    }
    let op = "op-cleanup-fails";
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    let guard = files::fail_test_photo_cleanup("photo.jpg");
    let first = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    drop(guard);
    assert_eq!(first.status(), StatusCode::INTERNAL_SERVER_ERROR);
    {
        let conn = state.db.lock().unwrap();
        assert!(
            !crate::db::get_delete_receipt(&conn, op)
                .unwrap()
                .unwrap()
                .completed,
            "failed cleanup must not complete the receipt"
        );
    }
    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::OK);
    assert_eq!(body_json(replay).await["receipt"], "completed");
    {
        let conn = state.db.lock().unwrap();
        assert!(
            crate::db::get_delete_receipt(&conn, op)
                .unwrap()
                .unwrap()
                .completed
        );
    }
    let conn = crate::photos::open_drive_db(mount.path()).unwrap();
    for (table, label) in [("photos", "index row"), ("favorites", "favorite")] {
        let count: i64 = conn
            .query_row(
                &format!("SELECT COUNT(*) FROM {table} WHERE path = 'photo.jpg'"),
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 0, "the replay removed the stale {label}");
    }
    let refs: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE drive_id = 'photos' AND path = 'photo.jpg'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(refs, 0, "the replay purged the album ref");
}

/// When a no-receipt rollback cannot carry the answers back, the document must
/// stay in Trash with its provenance: a later repair still knows what to move.
#[test]
fn a_failed_no_receipt_rollback_keeps_the_trash_entry_and_its_provenance() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), b"{}").unwrap();
    let form = mount.path().join("rsvp.lunaform");
    let answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"answers").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());

    let prefix = "1710000700-42";
    let entry = format!("{prefix}-rsvp.lunaform");
    files::fail_test_trash_bookkeeping(&entry);
    let rollback_guard = files::fail_test_trash_rollback(&entry);
    let result = {
        let conn = state.db.lock().unwrap();
        files::delete_to_trash_prefixed(&conn, "photos", "rsvp.lunaform", Some(&prefix))
    };
    files::clear_test_trash_bookkeeping();
    assert!(result.is_err());

    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let landed = layout.trash_dir(mount.path()).join(&entry);
    assert!(landed.exists(), "the document stays where its records are");
    assert!(!form.exists());
    let meta = files::trash_meta_map(mount.path());
    assert_eq!(
        meta.get(&entry).map(|m| m.original_path.as_str()),
        Some("rsvp.lunaform"),
        "provenance survives a failed rollback"
    );
    drop(rollback_guard);
}

/// A deferred-revoke trash move whose bookkeeping fails, and whose
/// rollback also fails, returns the error before the caller can record
/// or undo the move. The entry stays in Trash, so its deferred grants
/// and share links must die with the move instead of staying active on
/// the original path for whatever later occupies it.
#[test]
fn a_failed_deferred_rollback_revokes_the_subjects_on_the_original_path() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("note.txt"), b"note").unwrap();
    std::fs::write(mount.path().join("other.txt"), b"other").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    {
        let conn = state.db.lock().unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-note".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "note.txt".into(),
                album_id: String::new(),
                user_id: "sam".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-other".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "other.txt".into(),
                album_id: String::new(),
                user_id: "sam".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        crate::db::insert_access_link(
            &conn,
            &crate::db::AccessLinkRow {
                id: "l-note".into(),
                token_hash: "hash-note".into(),
                token: String::new(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "note.txt".into(),
                album_id: String::new(),
                caps: crate::access::CAP_VIEW,
                password_hash: String::new(),
                expires_at: None,
                created_by: "test".into(),
                created_at: 1,
            },
        )
        .unwrap();
    }

    // The deferred entry point stamps the entry with the current second;
    // cover the tick on either side so the failure hooks name the entry
    // this call lands regardless of when the second rolls over.
    let base = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let mut rollback_guards = Vec::new();
    for secs in base.saturating_sub(2)..=base + 3 {
        let entry = format!("{secs}-note.txt");
        files::fail_test_trash_bookkeeping(&entry);
        rollback_guards.push(files::fail_test_trash_rollback(&entry));
    }
    let result = {
        let conn = state.db.lock().unwrap();
        files::delete_to_trash_deferring_revoke(&conn, "photos", "note.txt")
    };
    files::clear_test_trash_bookkeeping();
    assert!(
        result.is_err(),
        "the bookkeeping failure reaches the caller"
    );

    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let landed = (base.saturating_sub(2)..=base + 3)
        .map(|secs| {
            layout
                .trash_dir(mount.path())
                .join(format!("{secs}-note.txt"))
        })
        .find(|path| path.exists())
        .expect("the document stays in Trash");
    assert!(landed.is_file());
    assert!(
        !mount.path().join("note.txt").exists(),
        "the original path is vacant, so nothing may keep its grants"
    );

    let conn = state.db.lock().unwrap();
    let count = |sql: &str| -> i64 { conn.query_row(sql, [], |r| r.get(0)).unwrap() };
    assert_eq!(
        count("SELECT COUNT(*) FROM access_members WHERE id = 'g-note'"),
        0,
        "the deferred member grant was revoked when the rollback failed"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM access_links WHERE id = 'l-note'"),
        0,
        "the deferred share link was revoked when the rollback failed"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM access_members WHERE id = 'g-other'"),
        1,
        "a grant on another path is untouched"
    );
    drop(rollback_guards);
}

/// Same failed deferred rollback as above, but the grants and link on
/// the trashed file are stored under a different casing than the file
/// itself. On a case-insensitive drive those spellings name the same
/// entry, so they must be captured while the file is still there and
/// revoked when it stays in Trash; a stored-spelling-only revoke would
/// leave them active for whatever later occupies the path.
#[test]
fn a_failed_deferred_rollback_revokes_subjects_stored_under_other_capitals() {
    let mount = tempfile::tempdir().unwrap();
    files::fsrules::force_rules_for_tests(mount.path(), files::fsrules::FsRules::for_fs("vfat"));
    std::fs::write(mount.path().join("Note.txt"), b"note").unwrap();
    std::fs::write(mount.path().join("Other.txt"), b"other").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    {
        let conn = state.db.lock().unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-note-alt".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "note.txt".into(),
                album_id: String::new(),
                user_id: "sam".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-other".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "other.txt".into(),
                album_id: String::new(),
                user_id: "sam".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-drive".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "".into(),
                album_id: String::new(),
                user_id: "sam".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        crate::db::insert_access_link(
            &conn,
            &crate::db::AccessLinkRow {
                id: "l-note-alt".into(),
                token_hash: "hash-note-alt".into(),
                token: String::new(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "NOTE.TXT".into(),
                album_id: String::new(),
                caps: crate::access::CAP_VIEW,
                password_hash: String::new(),
                expires_at: None,
                created_by: "test".into(),
                created_at: 1,
            },
        )
        .unwrap();
    }

    // The deferred entry point stamps the entry with the current second;
    // cover the tick on either side so the failure hooks name the entry
    // this call lands regardless of when the second rolls over.
    let base = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let mut rollback_guards = Vec::new();
    for secs in base.saturating_sub(2)..=base + 3 {
        let entry = format!("{secs}-Note.txt");
        files::fail_test_trash_bookkeeping(&entry);
        rollback_guards.push(files::fail_test_trash_rollback(&entry));
    }
    let result = {
        let conn = state.db.lock().unwrap();
        files::delete_to_trash_deferring_revoke(&conn, "photos", "Note.txt")
    };
    files::clear_test_trash_bookkeeping();
    assert!(
        result.is_err(),
        "the bookkeeping failure reaches the caller"
    );

    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let landed = (base.saturating_sub(2)..=base + 3)
        .map(|secs| {
            layout
                .trash_dir(mount.path())
                .join(format!("{secs}-Note.txt"))
        })
        .find(|path| path.exists())
        .expect("the document stays in Trash");
    assert!(landed.is_file());
    assert!(
        !mount.path().join("Note.txt").exists(),
        "the original path is vacant, so nothing may keep its grants"
    );

    let conn = state.db.lock().unwrap();
    let count = |sql: &str| -> i64 { conn.query_row(sql, [], |r| r.get(0)).unwrap() };
    assert_eq!(
        count("SELECT COUNT(*) FROM access_members WHERE id = 'g-note-alt'"),
        0,
        "the member grant stored in lower case was revoked when the rollback failed"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM access_links WHERE id = 'l-note-alt'"),
        0,
        "the share link stored in upper case was revoked when the rollback failed"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM access_members WHERE id = 'g-other'"),
        1,
        "a grant on another path is untouched"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM access_members WHERE id = 'g-drive'"),
        1,
        "a whole-drive grant is untouched"
    );
    drop(rollback_guards);
}

/// When the grant capture before a trash move cannot list the grants,
/// the delete must fail before the rename: reporting success (or
/// moving the file) on a partial capture would leave the uncaptured
/// grants active for whatever later occupies the path.
#[test]
fn a_failed_grant_capture_stops_a_trash_move_before_the_rename() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("note.txt"), b"note").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());

    let result = {
        let conn = state.db.lock().unwrap();
        conn.execute("DROP TABLE access_members", []).unwrap();
        files::delete_to_trash_deferring_revoke(&conn, "photos", "note.txt")
    };

    assert!(
        result.is_err(),
        "the capture failure reaches the caller instead of a partial snapshot"
    );
    assert_eq!(
        std::fs::read(mount.path().join("note.txt")).unwrap(),
        b"note",
        "the file never moved"
    );
    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    assert!(
        !trash.exists() || std::fs::read_dir(&trash).unwrap().next().is_none(),
        "nothing landed in Trash"
    );
}

/// A successful trash move revokes the grants stored under other
/// capitals too, not only after a failed rollback. Success used to
/// revoke by the exact stored spelling, so a differently-cased grant
/// survived the move and would apply to whatever later occupied the
/// path. The receipt snapshot captured before the rename must carry
/// those ids as well, so a replay revokes the same rows.
#[test]
fn a_successful_trash_revokes_subjects_stored_under_other_capitals() {
    let mount = tempfile::tempdir().unwrap();
    files::fsrules::force_rules_for_tests(mount.path(), files::fsrules::FsRules::for_fs("vfat"));
    std::fs::write(mount.path().join("Note.txt"), b"note").unwrap();
    std::fs::write(mount.path().join("Other.txt"), b"other").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    {
        let conn = state.db.lock().unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-note-alt".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "note.txt".into(),
                album_id: String::new(),
                user_id: "sam".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        crate::db::insert_access_link(
            &conn,
            &crate::db::AccessLinkRow {
                id: "l-note-alt".into(),
                token_hash: "hash-note-alt".into(),
                token: String::new(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "NOTE.TXT".into(),
                album_id: String::new(),
                caps: crate::access::CAP_VIEW,
                password_hash: String::new(),
                expires_at: None,
                created_by: "test".into(),
                created_at: 1,
            },
        )
        .unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-other".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "other.txt".into(),
                album_id: String::new(),
                user_id: "sam".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-drive".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "".into(),
                album_id: String::new(),
                user_id: "sam".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();

        let snapshot = files::trash_move_snapshot(&conn, "photos", "Note.txt").unwrap();
        assert!(
            snapshot.grant_ids.contains(&"g-note-alt".to_string()),
            "the receipt captures the lower-case member id: {:?}",
            snapshot.grant_ids
        );
        assert!(
            snapshot.grant_ids.contains(&"l-note-alt".to_string()),
            "the receipt captures the upper-case link id: {:?}",
            snapshot.grant_ids
        );
        assert!(
            !snapshot.grant_ids.contains(&"g-other".to_string()),
            "another file's grant is not captured: {:?}",
            snapshot.grant_ids
        );
        assert!(
            !snapshot.grant_ids.contains(&"g-drive".to_string()),
            "a whole-drive grant is not captured: {:?}",
            snapshot.grant_ids
        );

        files::delete_to_trash(&conn, "photos", "Note.txt").unwrap();
    }
    assert!(
        !mount.path().join("Note.txt").exists(),
        "the original path is vacant after the move"
    );

    let conn = state.db.lock().unwrap();
    let count = |sql: &str| -> i64 { conn.query_row(sql, [], |r| r.get(0)).unwrap() };
    assert_eq!(
        count("SELECT COUNT(*) FROM access_members WHERE id = 'g-note-alt'"),
        0,
        "the member grant stored in lower case was revoked on success"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM access_links WHERE id = 'l-note-alt'"),
        0,
        "the share link stored in upper case was revoked on success"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM access_members WHERE id = 'g-other'"),
        1,
        "a grant on another path is untouched"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM access_members WHERE id = 'g-drive'"),
        1,
        "a whole-drive grant is untouched"
    );
}

/// A crash between the rename and the completion leaves the replay to
/// revoke from the ids persisted on the receipt. Those ids must include
/// a grant stored under different capitals, and a replacement grant
/// earned at the freed path afterwards must survive the replay.
#[test]
fn a_receipt_replay_revokes_subjects_persisted_under_other_capitals() {
    let mount = tempfile::tempdir().unwrap();
    files::fsrules::force_rules_for_tests(mount.path(), files::fsrules::FsRules::for_fs("vfat"));
    std::fs::write(mount.path().join("Note.txt"), b"note").unwrap();
    std::fs::write(mount.path().join("Other.txt"), b"other").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let op = "op-alt-case-receipt";
    files::set_test_trash_nonce(op, 1_710_001_000);
    let prefix = files::trash_entry_prefix(op);

    let conn = state.db.lock().unwrap();
    crate::db::insert_access_member(
        &conn,
        &crate::db::AccessMemberRow {
            id: "g-note-alt".into(),
            subject_kind: crate::access::KIND_PATH.into(),
            drive_id: "photos".into(),
            path: "note.txt".into(),
            album_id: String::new(),
            user_id: "sam".into(),
            caps: crate::access::CAP_VIEW,
            created_by: "test".into(),
        },
    )
    .unwrap();
    crate::db::insert_access_link(
        &conn,
        &crate::db::AccessLinkRow {
            id: "l-note-alt".into(),
            token_hash: "hash-note-alt".into(),
            token: String::new(),
            subject_kind: crate::access::KIND_PATH.into(),
            drive_id: "photos".into(),
            path: "NOTE.TXT".into(),
            album_id: String::new(),
            caps: crate::access::CAP_VIEW,
            password_hash: String::new(),
            expires_at: None,
            created_by: "test".into(),
            created_at: 1,
        },
    )
    .unwrap();
    crate::db::insert_access_member(
        &conn,
        &crate::db::AccessMemberRow {
            id: "g-other".into(),
            subject_kind: crate::access::KIND_PATH.into(),
            drive_id: "photos".into(),
            path: "other.txt".into(),
            album_id: String::new(),
            user_id: "sam".into(),
            caps: crate::access::CAP_VIEW,
            created_by: "test".into(),
        },
    )
    .unwrap();

    let planned = files::planned_trash_path(&conn, "photos", "Note.txt", &prefix).unwrap();
    let snapshot = files::trash_move_snapshot(&conn, "photos", "Note.txt").unwrap();
    crate::db::begin_delete_receipt_with_snapshot(
        &conn, op, "u1", "photos", "Note.txt", None, &planned, &snapshot,
    )
    .unwrap();
    let persisted = crate::db::get_delete_receipt(&conn, op).unwrap().unwrap();
    assert!(
        persisted
            .snapshot
            .grant_ids
            .contains(&"g-note-alt".to_string()),
        "the persisted receipt carries the lower-case member id: {:?}",
        persisted.snapshot.grant_ids
    );
    assert!(
        persisted
            .snapshot
            .grant_ids
            .contains(&"l-note-alt".to_string()),
        "the persisted receipt carries the upper-case link id: {:?}",
        persisted.snapshot.grant_ids
    );

    // The rename landed but the completion did not: move the entry by
    // hand, the way the rename alone would leave it.
    let entry = planned.strip_prefix(".luna-trash/").unwrap().to_string();
    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    files::rename_noreplace(&mount.path().join("Note.txt"), &trash.join(&entry)).unwrap();

    // A replacement at the freed path earns its own grant afterwards.
    crate::db::insert_access_member(
        &conn,
        &crate::db::AccessMemberRow {
            id: "g-replacement".into(),
            subject_kind: crate::access::KIND_PATH.into(),
            drive_id: "photos".into(),
            path: "Note.txt".into(),
            album_id: String::new(),
            user_id: "sam".into(),
            caps: crate::access::CAP_VIEW,
            created_by: "test".into(),
        },
    )
    .unwrap();

    files::repair_trash_move(
        &conn,
        "photos",
        "Note.txt",
        &planned,
        op,
        &persisted.snapshot,
    )
    .unwrap();
    files::clear_test_trash_nonce(op);

    let count = |sql: &str| -> i64 { conn.query_row(sql, [], |r| r.get(0)).unwrap() };
    assert_eq!(
        count("SELECT COUNT(*) FROM access_members WHERE id = 'g-note-alt'"),
        0,
        "the replay revoked the member grant persisted in lower case"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM access_links WHERE id = 'l-note-alt'"),
        0,
        "the replay revoked the share link persisted in upper case"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM access_members WHERE id = 'g-replacement'"),
        1,
        "the replacement's own grant survives the replay"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM access_members WHERE id = 'g-other'"),
        1,
        "a grant on another path is untouched"
    );
}

/// A failed deferred rollback must not revoke grants for a separate
/// hard link to the trashed file that remains in place. Matching
/// device and inode under another name proves a short-name alias only
/// on a filesystem that exposes short names; on a case-sensitive drive
/// it is a distinct hard link, and its shares still apply to the file
/// readers reach through that remaining name.
#[test]
fn a_failed_rollback_keeps_grants_on_a_separate_hard_link() {
    let mount = tempfile::tempdir().unwrap();
    files::fsrules::force_rules_for_tests(mount.path(), files::fsrules::FsRules::NONE);
    std::fs::write(mount.path().join("note.txt"), b"note").unwrap();
    std::fs::hard_link(
        mount.path().join("note.txt"),
        mount.path().join("alias.txt"),
    )
    .unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    {
        let conn = state.db.lock().unwrap();
        for (id, path) in [("g-note", "note.txt"), ("g-alias", "alias.txt")] {
            crate::db::insert_access_member(
                &conn,
                &crate::db::AccessMemberRow {
                    id: id.into(),
                    subject_kind: crate::access::KIND_PATH.into(),
                    drive_id: "photos".into(),
                    path: path.into(),
                    album_id: String::new(),
                    user_id: "sam".into(),
                    caps: crate::access::CAP_VIEW,
                    created_by: "test".into(),
                },
            )
            .unwrap();
        }
        for (id, hash, path) in [
            ("l-note", "hash-note", "note.txt"),
            ("l-alias", "hash-alias", "alias.txt"),
        ] {
            crate::db::insert_access_link(
                &conn,
                &crate::db::AccessLinkRow {
                    id: id.into(),
                    token_hash: hash.into(),
                    token: String::new(),
                    subject_kind: crate::access::KIND_PATH.into(),
                    drive_id: "photos".into(),
                    path: path.into(),
                    album_id: String::new(),
                    caps: crate::access::CAP_VIEW,
                    password_hash: String::new(),
                    expires_at: None,
                    created_by: "test".into(),
                    created_at: 1,
                },
            )
            .unwrap();
        }
    }

    // The deferred entry point stamps the entry with the current second;
    // cover the tick on either side so the failure hooks name the entry
    // this call lands regardless of when the second rolls over.
    let base = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let mut rollback_guards = Vec::new();
    for secs in base.saturating_sub(2)..=base + 3 {
        let entry = format!("{secs}-note.txt");
        files::fail_test_trash_bookkeeping(&entry);
        rollback_guards.push(files::fail_test_trash_rollback(&entry));
    }
    let result = {
        let conn = state.db.lock().unwrap();
        files::delete_to_trash_deferring_revoke(&conn, "photos", "note.txt")
    };
    files::clear_test_trash_bookkeeping();
    assert!(
        result.is_err(),
        "the bookkeeping failure reaches the caller"
    );

    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let landed = (base.saturating_sub(2)..=base + 3)
        .map(|secs| {
            layout
                .trash_dir(mount.path())
                .join(format!("{secs}-note.txt"))
        })
        .find(|path| path.exists())
        .expect("the document stays in Trash");
    assert!(landed.is_file());
    assert!(
        !mount.path().join("note.txt").exists(),
        "the trashed name is vacant"
    );
    assert_eq!(
        std::fs::read(mount.path().join("alias.txt")).unwrap(),
        b"note",
        "the separate hard link remains in place with its bytes"
    );

    let conn = state.db.lock().unwrap();
    let count = |sql: &str| -> i64 { conn.query_row(sql, [], |r| r.get(0)).unwrap() };
    assert_eq!(
        count("SELECT COUNT(*) FROM access_members WHERE id = 'g-note'"),
        0,
        "the trashed name's member grant was revoked when the rollback failed"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM access_links WHERE id = 'l-note'"),
        0,
        "the trashed name's share link was revoked when the rollback failed"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM access_members WHERE id = 'g-alias'"),
        1,
        "the remaining hard link keeps its member grant"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM access_links WHERE id = 'l-alias'"),
        1,
        "the remaining hard link keeps its share link"
    );
    drop(rollback_guards);
}

/// A capture made from the listing response returns a generation that a later
/// delete must carry. A same-second replacement cannot reuse that generation.
#[tokio::test]
async fn a_listing_capture_generation_blocks_a_same_second_replacement() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let stamp = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1);
    std::fs::File::options()
        .write(true)
        .open(&source)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    let proof = files::source_content_at(&source).unwrap().unwrap();
    let generation = files::photo_generation(&proof);
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = crate::photos::open_drive_db(mount.path()).unwrap();
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, taken_at, kind, generation) VALUES ('photo.jpg', 'photo.jpg', 1200, 1, 1, 'image', ?1)",
            rusqlite::params![generation],
        )
        .unwrap();
    }
    let token = {
        let conn = state.db.lock().unwrap();
        files::photo_index_identity(&conn, "photos", "photo.jpg")
            .unwrap()
            .unwrap()
            .0
    };
    let capture_uri = format!(
        "/api/v1/drives/photos/files/photo-identity?path=photo.jpg&ident={}",
        token.replace('\0', "%00")
    );
    let captured = call(
        &app,
        json_req(Method::GET, &capture_uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(captured.status(), StatusCode::OK);
    let generation = body_json(captured).await["generation"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(!generation.is_empty());

    // Another client rewrites the bytes in the same second and keeps the size
    // and the whole-second mtime of the listed row.
    std::fs::write(&source, vec![b'b'; 1200]).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&source)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    let delete_uri = format!(
        "/api/v1/drives/photos/files?path=photo.jpg&size=1200&ident={}&generation={}",
        token.replace('\0', "%00"),
        generation
    );
    let res = call(
        &app,
        json_req(Method::DELETE, &delete_uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
    assert_eq!(std::fs::read(&source).unwrap(), vec![b'b'; 1200]);
}

/// Captures are keyed by the indexed generation, not the path: a fresh listing
/// after a replacement supplies a fresh proof, while the stale row cannot
/// delete the new file.
#[tokio::test]
async fn a_fresh_listing_supplies_a_new_photo_generation() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let stamp = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1);
    std::fs::File::options()
        .write(true)
        .open(&source)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    let old_proof = files::source_content_at(&source).unwrap().unwrap();
    let old_generation = files::photo_generation(&old_proof);
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = crate::photos::open_drive_db(mount.path()).unwrap();
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, taken_at, kind, generation) VALUES ('photo.jpg', 'photo.jpg', 1200, 1, 1, 'image', ?1)",
            rusqlite::params![old_generation],
        )
        .unwrap();
    }
    let old = {
        let conn = state.db.lock().unwrap();
        files::photo_index_identity(&conn, "photos", "photo.jpg")
            .unwrap()
            .unwrap()
            .0
    };
    let capture_uri = format!(
        "/api/v1/drives/photos/files/photo-identity?path=photo.jpg&ident={}",
        old.replace('\0', "%00")
    );
    let captured = call(
        &app,
        json_req(Method::GET, &capture_uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(captured.status(), StatusCode::OK);
    assert_eq!(
        body_json(captured).await["generation"].as_str().unwrap(),
        old_generation
    );

    // The file and its index row both change: a new listing gets a new token.
    std::fs::write(&source, vec![b'c'; 1300]).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&source)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    let fresh_proof = files::source_content_at(&source).unwrap().unwrap();
    let fresh_generation = files::photo_generation(&fresh_proof);
    {
        let conn = crate::photos::open_drive_db(mount.path()).unwrap();
        conn.execute(
            "UPDATE photos SET size = 1300, taken_at = 2, generation = ?1 WHERE path = 'photo.jpg'",
            rusqlite::params![fresh_generation],
        )
        .unwrap();
    }
    let fresh = {
        let conn = state.db.lock().unwrap();
        files::photo_index_identity(&conn, "photos", "photo.jpg")
            .unwrap()
            .unwrap()
            .0
    };
    assert_ne!(fresh, old);
    let capture_uri = format!(
        "/api/v1/drives/photos/files/photo-identity?path=photo.jpg&ident={}",
        fresh.replace('\0', "%00")
    );
    let captured = call(
        &app,
        json_req(Method::GET, &capture_uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(captured.status(), StatusCode::OK);
    assert_eq!(
        body_json(captured).await["generation"].as_str().unwrap(),
        fresh_generation
    );
    assert_ne!(fresh_generation, old_generation);

    let stale_uri = format!(
        "/api/v1/drives/photos/files?path=photo.jpg&size=1200&ident={}&generation={}",
        old.replace('\0', "%00"),
        old_generation
    );
    let stale = call(
        &app,
        json_req(Method::DELETE, &stale_uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    assert!(
        source.exists(),
        "the stale row cannot delete the replacement"
    );

    let fresh_uri = format!(
        "/api/v1/drives/photos/files?path=photo.jpg&size=1300&ident={}&generation={}",
        fresh.replace('\0', "%00"),
        fresh_generation
    );
    let res = call(
        &app,
        json_req(Method::DELETE, &fresh_uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(!source.exists(), "the fresh row can delete its own photo");
}

/// A rollback whose document cannot return must carry the form records back
/// to Trash too, instead of leaving the answers at the original path while the
/// document stays in Trash.
#[test]
fn a_failed_document_rollback_compensates_the_moved_records() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"answers").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());

    let prefix = "1710000800-42";
    let entry = format!("{prefix}-rsvp.lunaform");
    let _bookkeeping = files::fail_test_trash_bookkeeping(&entry);
    let _document = files::fail_test_trash_rollback_document(&entry);
    let result = {
        let conn = state.db.lock().unwrap();
        files::delete_to_trash_prefixed(&conn, "photos", "forms/rsvp.lunaform", Some(prefix))
    };
    assert!(result.is_err());

    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let landed = layout.trash_dir(mount.path()).join(&entry);
    assert!(landed.exists(), "the document stays in Trash");
    assert!(!form.exists());
    assert!(
        !answers.exists(),
        "the answers did not stay at the original path"
    );
    let sidecar = crate::api::forms::responses_db_for(mount.path(), &landed).unwrap();
    assert!(sidecar.exists(), "the answers were carried back to Trash");
    let meta = files::trash_meta_map(mount.path());
    assert_eq!(
        meta.get(&entry).map(|m| m.original_path.as_str()),
        Some("forms/rsvp.lunaform"),
        "provenance still names the entry for a later repair"
    );
}

/// When cleanup failed and a replacement reused the original path, replay must
/// still remove the deleted generation's favorites and album refs, without
/// touching rows the replacement earned.
#[tokio::test]
async fn a_reused_path_replay_purges_only_the_recorded_generations_rows() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let (_dir, app, _state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = crate::photos::open_drive_db(mount.path()).unwrap();
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, taken_at, kind) VALUES ('photo.jpg', 'photo.jpg', 1200, 1, 1, 'image')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO favorites (user_id, path, created_at) VALUES ('old', 'photo.jpg', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at) VALUES ('old-album', 'photos', 'photo.jpg', 1)",
            [],
        )
        .unwrap();
    }
    let op = "op-reused-path-cleanup";
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    let guard = files::fail_test_photo_cleanup("photo.jpg");
    let first = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    drop(guard);
    assert_eq!(first.status(), StatusCode::INTERNAL_SERVER_ERROR);

    // A replacement at the original path earns its own favorite and album ref.
    std::fs::write(&source, vec![b'z'; 1200]).unwrap();
    {
        let conn = crate::photos::open_drive_db(mount.path()).unwrap();
        conn.execute(
            "INSERT INTO favorites (user_id, path, created_at) VALUES ('new', 'photo.jpg', 9)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at) VALUES ('new-album', 'photos', 'photo.jpg', 9)",
            [],
        )
        .unwrap();
    }
    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::OK);
    assert_eq!(body_json(replay).await["receipt"], "completed");

    let conn = crate::photos::open_drive_db(mount.path()).unwrap();
    let old_fav: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM favorites WHERE user_id = 'old' AND path = 'photo.jpg'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let new_fav: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM favorites WHERE user_id = 'new' AND path = 'photo.jpg'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(old_fav, 0, "the deleted generation's favorite was purged");
    assert_eq!(new_fav, 1, "the replacement's favorite survives");
    let old_album: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE album_id = 'old-album' AND path = 'photo.jpg'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let new_album: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE album_id = 'new-album' AND path = 'photo.jpg'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        old_album, 0,
        "the deleted generation's album ref was purged"
    );
    assert_eq!(new_album, 1, "the replacement's album ref survives");
}

/// The generation is stored when the row is indexed and travels with every
/// listing. A replacement at the same path with the same display metadata
/// cannot re-capture that generation or reuse it on delete.
#[tokio::test]
async fn an_indexed_generation_travels_with_the_listing_and_blocks_a_replacement() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    crate::photos::index_one_meta("photos", mount.path(), "photo.jpg")
        .unwrap()
        .unwrap();
    let listed = call(
        &app,
        json_req(
            Method::GET,
            "/api/v1/photos",
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(listed.status(), StatusCode::OK);
    let body = body_json(listed).await;
    let generation = body["items"][0]["generation"].as_str().unwrap().to_string();
    assert!(
        !generation.is_empty(),
        "the listing carries the indexed proof"
    );
    let token = {
        let conn = state.db.lock().unwrap();
        files::photo_index_identity(&conn, "photos", "photo.jpg")
            .unwrap()
            .unwrap()
            .0
    };
    let encoded = token.replace('\0', "%00");
    let capture_uri =
        format!("/api/v1/drives/photos/files/photo-identity?path=photo.jpg&ident={encoded}");
    let captured = call(
        &app,
        json_req(Method::GET, &capture_uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(captured.status(), StatusCode::OK);

    // Same bytes length and same listed metadata, different content.
    std::fs::write(&source, vec![b'b'; 1200]).unwrap();
    let recaptured = call(
        &app,
        json_req(Method::GET, &capture_uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert!(
        !recaptured.status().is_success(),
        "a replacement cannot capture the indexed row's generation"
    );
    let delete_uri = format!(
        "/api/v1/drives/photos/files?path=photo.jpg&size=1200&ident={encoded}&generation={generation}"
    );
    let res = call(
        &app,
        json_req(Method::DELETE, &delete_uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
    assert_eq!(std::fs::read(&source).unwrap(), vec![b'b'; 1200]);
}

/// A replay after a replacement must purge only the memberships recorded on
/// the source drive, leave a same-second re-add alone, and repair an album
/// cover removed from an album whose home is another drive.
#[tokio::test]
async fn a_reused_path_replay_scopes_memberships_and_repairs_the_cover() {
    let photos_mount = tempfile::tempdir().unwrap();
    let albums_mount = tempfile::tempdir().unwrap();
    let source = photos_mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(photos_mount.path());
    let prefix = luna_core::marker::pick_prefix(albums_mount.path()).unwrap();
    crate::drives::drive_db::create(
        albums_mount.path(),
        &luna_core::marker::Marker::new("albums", "Albums"),
        &prefix,
    )
    .unwrap();
    {
        let conn = state.db.lock().unwrap();
        crate::db::upsert_drive(
            &conn,
            "albums",
            "Albums",
            "as_is",
            "ext4",
            "sdb",
            albums_mount.path().to_str().unwrap(),
        )
        .unwrap();
    }
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, taken_at, kind) VALUES ('photo.jpg', 'photo.jpg', 1200, 1, 1, 'image')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO favorites (user_id, path, created_at, membership_id) VALUES ('old', 'photo.jpg', 1, 'm-old')",
            [],
        )
        .unwrap();
    }
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        conn.execute(
            "INSERT INTO favorites (user_id, path, created_at, membership_id) VALUES ('old', 'photo.jpg', 1, 'm-other')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO albums (id, owner_user_id, name, created_at, cover_path, cover_drive_id) VALUES ('trip', 'u1', 'Trip', 1, 'photo.jpg', 'photos')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at, membership_id) VALUES ('trip', 'photos', 'photo.jpg', 1, 'a-old')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at, membership_id) VALUES ('trip', 'other', 'keep.jpg', 2, 'a-keep')",
            [],
        )
        .unwrap();
    }
    let op = "op-scoped-replay";
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    let guard = files::fail_test_photo_cleanup("photo.jpg");
    let first = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    drop(guard);
    assert_eq!(first.status(), StatusCode::INTERNAL_SERVER_ERROR);

    // Same user, same path and same second, but a new membership row: replay
    // must not delete it by timestamp alone.
    {
        let conn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
        conn.execute(
            "DELETE FROM favorites WHERE user_id = 'old' AND path = 'photo.jpg'",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO favorites (user_id, path, created_at, membership_id) VALUES ('old', 'photo.jpg', 1, 'm-new')",
            [],
        )
        .unwrap();
    }
    std::fs::write(&source, vec![b'z'; 1200]).unwrap();
    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::OK);

    let source_db = crate::photos::open_drive_db(photos_mount.path()).unwrap();
    let kept: String = source_db
        .query_row(
            "SELECT membership_id FROM favorites WHERE user_id = 'old' AND path = 'photo.jpg'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(kept, "m-new", "the same-second re-add survives replay");
    let album_db = crate::photos::open_drive_db(albums_mount.path()).unwrap();
    let other_fav: i64 = album_db
        .query_row(
            "SELECT COUNT(*) FROM favorites WHERE user_id = 'old' AND path = 'photo.jpg'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        other_fav, 1,
        "a same-path favorite on another drive survives"
    );
    let old_item: i64 = album_db
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE membership_id = 'a-old'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        old_item, 0,
        "the recorded membership in another home was purged"
    );
    let (cover_path, cover_drive): (String, String) = album_db
        .query_row(
            "SELECT cover_path, cover_drive_id FROM albums WHERE id = 'trip'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(cover_path, "keep.jpg");
    assert_eq!(cover_drive, "other");
}

/// A reverse repath whose answers sidecar fails must return the uploads it
/// already moved, so the form and its answers stay together in Trash.
#[test]
fn a_failed_answers_move_returns_the_form_uploads() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let uploads = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("note.txt"), b"upload").unwrap();
    let answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"answers").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());

    let prefix = "1710000900-42";
    let entry = format!("{prefix}-rsvp.lunaform");
    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash_path = layout.trash_dir(mount.path()).join(&entry);
    let _bookkeeping = files::fail_test_trash_bookkeeping(&entry);
    let _sidecar = crate::api::forms::fail_test_form_sidecar_move(&trash_path);
    let result = {
        let conn = state.db.lock().unwrap();
        files::delete_to_trash_prefixed(&conn, "photos", "forms/rsvp.lunaform", Some(prefix))
    };
    assert!(result.is_err());

    assert!(trash_path.exists(), "the document stays in Trash");
    let sidecar = crate::api::forms::responses_db_for(mount.path(), &trash_path).unwrap();
    assert!(sidecar.exists(), "the answers stay with the document");
    let trashed_uploads = crate::api::forms::files_dir_for(mount.path(), &trash_path).unwrap();
    assert!(
        trashed_uploads.join("note.txt").exists(),
        "the uploads were returned to Trash after the sidecar failed"
    );
    assert!(!uploads.join("note.txt").exists());
}

/// An ordinary delete has no receipt to replay. When an unrelated album drive
/// fails during cleanup, the landed move must still be reported so the client
/// can refresh instead of retrying a delete at a reused path.
#[tokio::test]
async fn a_no_receipt_cleanup_failure_reports_the_landed_move() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let (_dir, app, _state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = crate::photos::open_drive_db(mount.path()).unwrap();
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, taken_at, kind) VALUES ('photo.jpg', 'photo.jpg', 1200, 1, 1, 'image')",
            [],
        )
        .unwrap();
    }
    let guard = files::fail_test_photo_cleanup("photo.jpg");
    let res = call(
        &app,
        json_req(
            Method::DELETE,
            "/api/v1/drives/photos/files?path=photo.jpg&size=1200",
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    drop(guard);
    assert_eq!(res.status(), StatusCode::OK);
    let body = body_json(res).await;
    assert_eq!(body["cleanup"], "pending");
    assert!(body["trash_path"].as_str().is_some());
    assert!(!source.exists(), "the move landed before cleanup failed");
}

/// A row indexed before its thumbnail lands can carry a token whose dimensions
/// and undated fallback differ from the index-time token. The recorded
/// generation, not that display metadata, must still name the file on delete.
#[tokio::test]
async fn an_incremental_photo_can_be_trashed_after_its_display_row_changes() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    crate::photos::index_one_meta("photos", mount.path(), "photo.jpg")
        .unwrap()
        .unwrap();
    {
        let conn = crate::photos::open_drive_db(mount.path()).unwrap();
        conn.execute(
            "UPDATE photos SET width = 4000, height = 3000 WHERE path = 'photo.jpg'",
            [],
        )
        .unwrap();
    }
    let (token, generation) = {
        let conn = state.db.lock().unwrap();
        let token = files::photo_index_identity(&conn, "photos", "photo.jpg")
            .unwrap()
            .unwrap()
            .0;
        let generation = files::photo_index_generation(&conn, "photos", "photo.jpg")
            .unwrap()
            .unwrap();
        (token, generation)
    };
    assert!(!generation.is_empty());
    let uri = format!(
        "/api/v1/drives/photos/files?path=photo.jpg&size=1200&ident={}&generation={}",
        token.replace('\0', "%00"),
        generation
    );
    let res = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(!source.exists(), "the indexed row moved to Trash");

    // A row the indexer never gave a generation cannot mint one at delete time.
    std::fs::write(mount.path().join("other.jpg"), vec![b'b'; 1200]).unwrap();
    {
        let conn = crate::photos::open_drive_db(mount.path()).unwrap();
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, taken_at, kind) VALUES ('other.jpg', 'other.jpg', 1200, 1, 0, 'image')",
            [],
        )
        .unwrap();
    }
    let other = {
        let conn = state.db.lock().unwrap();
        files::photo_index_identity(&conn, "photos", "other.jpg")
            .unwrap()
            .unwrap()
            .0
    };
    let capture_uri = format!(
        "/api/v1/drives/photos/files/photo-identity?path=other.jpg&ident={}",
        other.replace('\0', "%00")
    );
    let captured = call(
        &app,
        json_req(Method::GET, &capture_uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert!(
        !captured.status().is_success(),
        "an unindexed row has no generation to capture"
    );
}

#[test]
fn a_renamed_photo_keeps_its_proof_and_reindexes_a_changed_file() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let stamp = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1);
    std::fs::File::options()
        .write(true)
        .open(&source)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    let (_dir, _app, _state) = test_app_with_state(mount.path());
    crate::photos::index_one_meta("photos", mount.path(), "photo.jpg")
        .unwrap()
        .unwrap();
    let old_thumb = crate::photos::thumb_path(mount.path(), "photos", "photo.jpg").unwrap();
    std::fs::create_dir_all(old_thumb.parent().unwrap()).unwrap();
    std::fs::write(&old_thumb, b"preview of the renamed file").unwrap();
    {
        let dconn = crate::drives::drive_db::open(mount.path()).unwrap();
        dconn
            .execute(
                "UPDATE photos SET has_thumb = 1 WHERE path = 'photo.jpg'",
                [],
            )
            .unwrap();
    }
    let dest = mount.path().join("moved.jpg");
    std::fs::rename(&source, &dest).unwrap();
    crate::photos::rename_indexed_path(mount.path(), "photos", "photo.jpg", "moved.jpg").unwrap();
    let new_thumb = crate::photos::thumb_path(mount.path(), "photos", "moved.jpg").unwrap();
    assert!(new_thumb.exists(), "the same file keeps its preview");
    assert!(
        !old_thumb.exists(),
        "the old path no longer holds the preview"
    );
    let generation = {
        let dconn = crate::drives::drive_db::open(mount.path()).unwrap();
        dconn
            .query_row(
                "SELECT generation FROM photos WHERE path = 'moved.jpg'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap()
    };
    assert!(!generation.is_empty());
    let dconn = crate::drives::drive_db::open(mount.path()).unwrap();
    let meta = std::fs::symlink_metadata(&dest).unwrap();
    assert!(
        files::photo_index_capture_matches(&dconn, "moved.jpg", &generation, &meta).unwrap(),
        "rename rebuilt the proof at the new path"
    );
    assert!(
        !files::photo_index_capture_matches(&dconn, "photo.jpg", &generation, &meta).unwrap(),
        "the old path no longer vouches for this file"
    );
    // Same length and whole-second mtime, but different bytes and change times.
    std::fs::write(&dest, vec![b'z'; 1200]).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&dest)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    let meta = std::fs::symlink_metadata(&dest).unwrap();
    assert!(
        !files::photo_index_capture_matches(&dconn, "moved.jpg", &generation, &meta).unwrap(),
        "a rescan must not reuse the cache for a replaced file"
    );
}

/// A rename onto a different entry must not carry the old thumbnail forward.
/// With the same size and whole-second mtime, the cached row would otherwise
/// let the replacement inherit the preview and a proof at the next index pass.
#[test]
fn a_rename_onto_a_replacement_drops_the_stale_thumbnail() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let stamp = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1);
    std::fs::File::options()
        .write(true)
        .open(&source)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    let (_dir, _app, _state) = test_app_with_state(mount.path());
    crate::photos::index_one_meta("photos", mount.path(), "photo.jpg")
        .unwrap()
        .unwrap();
    let old_thumb = crate::photos::thumb_path(mount.path(), "photos", "photo.jpg").unwrap();
    std::fs::create_dir_all(old_thumb.parent().unwrap()).unwrap();
    std::fs::write(&old_thumb, b"preview of the old file").unwrap();
    {
        let dconn = crate::drives::drive_db::open(mount.path()).unwrap();
        dconn
            .execute(
                "UPDATE photos SET has_thumb = 1 WHERE path = 'photo.jpg'",
                [],
            )
            .unwrap();
    }
    // The rename lands on a different file of the same size and mtime.
    std::fs::remove_file(&source).unwrap();
    let dest = mount.path().join("moved.jpg");
    std::fs::write(&dest, vec![b'z'; 1200]).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&dest)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    crate::photos::rename_indexed_path(mount.path(), "photos", "photo.jpg", "moved.jpg").unwrap();
    crate::photos::index_one_meta("photos", mount.path(), "moved.jpg").unwrap();
    let new_thumb = crate::photos::thumb_path(mount.path(), "photos", "moved.jpg").unwrap();
    assert!(
        !new_thumb.exists(),
        "the old preview must not be carried onto a replacement"
    );
    let dconn = crate::drives::drive_db::open(mount.path()).unwrap();
    let generation: String = dconn
        .query_row(
            "SELECT generation FROM photos WHERE path = 'moved.jpg'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let proof = files::source_content_at(&dest).unwrap().unwrap();
    assert_eq!(
        generation,
        files::photo_generation(&proof),
        "the published generation names the replacement"
    );
    assert!(
        files::photo_index_capture_matches(
            &dconn,
            "moved.jpg",
            &generation,
            &std::fs::symlink_metadata(&dest).unwrap()
        )
        .unwrap(),
        "the replacement is indexed before its proof is published"
    );
}

/// A rename with no indexed row has nothing to prove. It must not hash the
/// file and leave a capture behind for a path the media indexer may not claim.
#[test]
fn renaming_a_non_photo_does_not_publish_a_photo_capture() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("note.txt");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let dest = mount.path().join("moved.txt");
    std::fs::rename(&source, &dest).unwrap();
    let (_dir, _app, _state) = test_app_with_state(mount.path());
    crate::photos::rename_indexed_path(mount.path(), "photos", "note.txt", "moved.txt").unwrap();
    let dconn = crate::drives::drive_db::open(mount.path()).unwrap();
    let captures: i64 = dconn
        .query_row(
            "SELECT COUNT(*) FROM photo_identities WHERE path = 'moved.txt'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(captures, 0, "no photo row means there is nothing to prove");
}

#[tokio::test]
async fn a_replayed_re_add_membership_keeps_the_album_cover() {
    let photos_mount = tempfile::tempdir().unwrap();
    let albums_mount = tempfile::tempdir().unwrap();
    std::fs::write(photos_mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(photos_mount.path());
    let prefix = luna_core::marker::pick_prefix(albums_mount.path()).unwrap();
    crate::drives::drive_db::create(
        albums_mount.path(),
        &luna_core::marker::Marker::new("albums", "Albums"),
        &prefix,
    )
    .unwrap();
    {
        let conn = state.db.lock().unwrap();
        crate::db::upsert_drive(
            &conn,
            "albums",
            "Albums",
            "as_is",
            "ext4",
            "sdb",
            albums_mount.path().to_str().unwrap(),
        )
        .unwrap();
    }
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        conn.execute(
            "INSERT INTO albums (id, owner_user_id, name, created_at, cover_path, cover_drive_id) VALUES ('trip', 'u1', 'Trip', 1, 'photo.jpg', 'photos')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at, membership_id) VALUES ('trip', 'photos', 'photo.jpg', 1, 'a-old')",
            [],
        )
        .unwrap();
    }
    let op = "op-readd-cover";
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    let guard = files::fail_test_photo_cleanup("photo.jpg");
    let first = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    drop(guard);
    assert_eq!(first.status(), StatusCode::INTERNAL_SERVER_ERROR);
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at, membership_id) VALUES ('trip', 'photos', 'photo.jpg', 2, 'a-new')",
            [],
        )
        .unwrap();
    }
    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::OK);
    let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
    let ids: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT membership_id FROM album_items WHERE album_id = 'trip'")
            .unwrap();
        stmt.query_map([], |row| row.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    };
    assert_eq!(ids, vec!["a-new".to_string()]);
    let (cover, drive): (String, String) = conn
        .query_row(
            "SELECT cover_path, cover_drive_id FROM albums WHERE id = 'trip'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!((cover.as_str(), drive.as_str()), ("photo.jpg", "photos"));
}

#[tokio::test]
async fn a_replay_waits_for_an_offline_album_home() {
    let photos_mount = tempfile::tempdir().unwrap();
    let albums_mount = tempfile::tempdir().unwrap();
    std::fs::write(photos_mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(photos_mount.path());
    let prefix = luna_core::marker::pick_prefix(albums_mount.path()).unwrap();
    crate::drives::drive_db::create(
        albums_mount.path(),
        &luna_core::marker::Marker::new("albums", "Albums"),
        &prefix,
    )
    .unwrap();
    {
        let conn = state.db.lock().unwrap();
        crate::db::upsert_drive(
            &conn,
            "albums",
            "Albums",
            "as_is",
            "ext4",
            "sdb",
            albums_mount.path().to_str().unwrap(),
        )
        .unwrap();
    }
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        conn.execute(
            "INSERT INTO albums (id, owner_user_id, name, created_at, cover_path, cover_drive_id) VALUES ('trip', 'u1', 'Trip', 1, 'photo.jpg', 'photos')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at, membership_id) VALUES ('trip', 'photos', 'photo.jpg', 1, 'a-old')",
            [],
        )
        .unwrap();
    }
    let op = "op-offline-home";
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    let guard = files::fail_test_photo_cleanup("photo.jpg");
    let first = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    drop(guard);
    assert_eq!(first.status(), StatusCode::INTERNAL_SERVER_ERROR);
    {
        let conn = state.db.lock().unwrap();
        conn.execute(
            "UPDATE drives SET state = 'missing' WHERE id = 'albums'",
            [],
        )
        .unwrap();
    }
    let offline = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert!(
        !offline.status().is_success(),
        "a recorded album home that is offline leaves cleanup pending"
    );
    assert!(
        !photos_mount.path().join("photo.jpg").exists(),
        "the original path is vacant, so this replay takes the cleanup path"
    );
    {
        let conn = state.db.lock().unwrap();
        assert!(
            !crate::db::get_delete_receipt(&conn, op)
                .unwrap()
                .unwrap()
                .completed
        );
    }
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        let remaining: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM album_items WHERE membership_id = 'a-old'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            remaining, 1,
            "the offline home still owns the old membership"
        );
    }
    {
        let conn = state.db.lock().unwrap();
        conn.execute("UPDATE drives SET state = 'as_is' WHERE id = 'albums'", [])
            .unwrap();
    }
    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::OK);
    let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
    let remaining: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE membership_id = 'a-old'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(remaining, 0, "the recorded membership was purged on replay");
}

/// The occupied-path replay checks recorded homes when it purges membership by
/// id. It must refuse to settle while one of those homes is offline, just as
/// the vacant-path replay does.
#[tokio::test]
async fn a_replay_with_a_replacement_waits_for_an_offline_album_home() {
    let photos_mount = tempfile::tempdir().unwrap();
    let albums_mount = tempfile::tempdir().unwrap();
    std::fs::write(photos_mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(photos_mount.path());
    let prefix = luna_core::marker::pick_prefix(albums_mount.path()).unwrap();
    crate::drives::drive_db::create(
        albums_mount.path(),
        &luna_core::marker::Marker::new("albums", "Albums"),
        &prefix,
    )
    .unwrap();
    {
        let conn = state.db.lock().unwrap();
        crate::db::upsert_drive(
            &conn,
            "albums",
            "Albums",
            "as_is",
            "ext4",
            "sdb",
            albums_mount.path().to_str().unwrap(),
        )
        .unwrap();
    }
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        conn.execute(
            "INSERT INTO albums (id, owner_user_id, name, created_at, cover_path, cover_drive_id) VALUES ('trip', 'u1', 'Trip', 1, 'photo.jpg', 'photos')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at, membership_id) VALUES ('trip', 'photos', 'photo.jpg', 1, 'a-old')",
            [],
        )
        .unwrap();
    }
    let op = "op-offline-home-replacement";
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    {
        let conn = state.db.lock().unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        let entry_prefix = files::trash_entry_prefix(op);
        let planned =
            files::planned_trash_path(&conn, "photos", "photo.jpg", &entry_prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
        files::record_photo_cleanup_owner(&conn, "photos", op, "photo.jpg", None).unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &user.id,
            "photos",
            "photo.jpg",
            Some(1200),
            &planned,
            &snapshot,
        )
        .unwrap();
        files::delete_to_trash_prefixed(&conn, "photos", "photo.jpg", Some(&entry_prefix)).unwrap();
    }
    // A replacement holds the original path, so the replay takes the branch
    // that purges the exact recorded memberships.
    std::fs::write(photos_mount.path().join("photo.jpg"), vec![b'b'; 1200]).unwrap();
    {
        let conn = state.db.lock().unwrap();
        conn.execute(
            "UPDATE drives SET state = 'missing' WHERE id = 'albums'",
            [],
        )
        .unwrap();
    }
    let offline = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert!(
        !offline.status().is_success(),
        "a replacement at the original path cannot settle with an offline home"
    );
    {
        let conn = state.db.lock().unwrap();
        assert!(
            !crate::db::get_delete_receipt(&conn, op)
                .unwrap()
                .unwrap()
                .completed
        );
    }
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        let remaining: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM album_items WHERE membership_id = 'a-old'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            remaining, 1,
            "the offline home still owns the old membership"
        );
    }
    {
        let conn = state.db.lock().unwrap();
        conn.execute("UPDATE drives SET state = 'as_is' WHERE id = 'albums'", [])
            .unwrap();
    }
    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::OK);
    let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
    let remaining: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE membership_id = 'a-old'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(remaining, 0, "the recorded membership was purged on replay");
}

#[test]
fn a_failed_sidecar_move_leaves_a_preexisting_uploads_folder_alone() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let prefix = "1710001000-42";
    let entry = format!("{prefix}-rsvp.lunaform");
    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let landed = layout.trash_dir(mount.path()).join(&entry);
    let destination = crate::api::forms::files_dir_for(mount.path(), &landed).unwrap();
    std::fs::create_dir_all(&destination).unwrap();
    std::fs::write(destination.join("note.txt"), b"newer upload").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let _bookkeeping = files::fail_test_trash_bookkeeping(&entry);
    let _sidecar = crate::api::forms::fail_test_form_sidecar_move(&form);
    let result = {
        let conn = state.db.lock().unwrap();
        files::delete_to_trash_prefixed(&conn, "photos", "forms/rsvp.lunaform", Some(prefix))
    };
    assert!(result.is_err());
    assert!(
        destination.join("note.txt").exists(),
        "a destination this attempt never moved must not be pulled back"
    );
    let source_folder = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    assert!(
        !source_folder.exists(),
        "compensation must not invent a folder at the source"
    );
}

/// A replacement reindexed through the watcher path must not keep the old
/// preview: the listing would pair the old picture with a generation that
/// authorizes deleting the replacement.
#[test]
fn a_reindexed_replacement_rebuilds_its_preview() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, _state) = test_app_with_state(mount.path());
    let path = mount.path().join("photo.png");
    image::RgbaImage::from_pixel(800, 600, image::Rgba([200, 10, 10, 255]))
        .save(&path)
        .unwrap();
    crate::photos::index_one("photos", mount.path(), "photo.png")
        .unwrap()
        .unwrap();
    let thumb = crate::photos::thumb_path(mount.path(), "photos", "photo.png").unwrap();
    assert!(thumb.exists());
    let old_preview = std::fs::read(&thumb).unwrap();

    // Same dimensions, different pixels. The capture changes even when the
    // byte length and the whole-second mtime do not.
    image::RgbaImage::from_pixel(800, 600, image::Rgba([10, 200, 10, 255]))
        .save(&path)
        .unwrap();
    let stamp = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1);
    std::fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    crate::photos::index_one_meta("photos", mount.path(), "photo.png")
        .unwrap()
        .unwrap();
    assert!(
        !thumb.exists(),
        "a changed capture invalidates the cached preview"
    );
    crate::photos::finish_thumb("photos", mount.path(), "photo.png").unwrap();
    let new_preview = std::fs::read(&thumb).unwrap();
    assert_ne!(
        new_preview, old_preview,
        "the preview is drawn from the replacement"
    );

    let dconn = crate::drives::drive_db::open(mount.path()).unwrap();
    let generation: String = dconn
        .query_row(
            "SELECT generation FROM photos WHERE path = 'photo.png'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let proof = files::source_content_at(&path).unwrap().unwrap();
    assert_eq!(generation, files::photo_generation(&proof));
    assert!(
        files::photo_index_capture_matches(
            &dconn,
            "photo.png",
            &generation,
            &std::fs::symlink_metadata(&path).unwrap()
        )
        .unwrap(),
        "the published generation names the file the preview shows"
    );
}

/// A rename onto a replacement drops the old photo's favorites and album rows
/// instead of letting the replacement inherit them.
#[test]
fn a_rename_onto_a_replacement_drops_the_old_memberships() {
    let mount = tempfile::tempdir().unwrap();
    let source = mount.path().join("photo.jpg");
    std::fs::write(&source, vec![b'a'; 1200]).unwrap();
    let stamp = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1);
    std::fs::File::options()
        .write(true)
        .open(&source)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    let (_dir, _app, _state) = test_app_with_state(mount.path());
    crate::photos::index_one_meta("photos", mount.path(), "photo.jpg")
        .unwrap()
        .unwrap();
    {
        let dconn = crate::drives::drive_db::open(mount.path()).unwrap();
        dconn
            .execute(
                "INSERT INTO favorites (user_id, path, created_at) VALUES ('u1', 'photo.jpg', 1)",
                [],
            )
            .unwrap();
        dconn
            .execute(
                "INSERT INTO albums (id, owner_user_id, name, created_at, cover_path, cover_drive_id) VALUES ('trip', 'u1', 'Trip', 1, 'photo.jpg', 'photos')",
                [],
            )
            .unwrap();
        dconn
            .execute(
                "INSERT INTO album_items (album_id, drive_id, path, added_at) VALUES ('trip', 'photos', 'photo.jpg', 1)",
                [],
            )
            .unwrap();
    }
    std::fs::remove_file(&source).unwrap();
    let dest = mount.path().join("moved.jpg");
    std::fs::write(&dest, vec![b'z'; 1200]).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&dest)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    crate::photos::rename_indexed_path(mount.path(), "photos", "photo.jpg", "moved.jpg").unwrap();

    let dconn = crate::drives::drive_db::open(mount.path()).unwrap();
    for path in ["photo.jpg", "moved.jpg"] {
        let fav: i64 = dconn
            .query_row(
                "SELECT COUNT(*) FROM favorites WHERE path = ?1",
                [path],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(fav, 0, "no favorite follows the replacement at {path}");
        let item: i64 = dconn
            .query_row(
                "SELECT COUNT(*) FROM album_items WHERE path = ?1",
                [path],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(item, 0, "no album row follows the replacement at {path}");
    }
    let cover: String = dconn
        .query_row(
            "SELECT cover_path FROM albums WHERE id = 'trip'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(cover, "", "the deleted photo's cover is repaired");
}

/// A receipted delete stages a form's answers at its trash entry before the
/// rename frees the original path. An ordinary form written there later cannot
/// inherit them even when a replay skips the sidecar for an occupied path.
#[tokio::test]
async fn a_receipt_stages_form_answers_before_the_rename() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"original answers").unwrap();
    let (dir, app) = test_app(mount.path());
    let op = "op-stage-form-answers";
    files::set_test_trash_nonce(op, 1_710_000_700);
    let prefix = files::trash_entry_prefix(op);
    let entry = format!("{prefix}-rsvp.lunaform");
    {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let planned =
            files::planned_trash_path(&conn, "photos", "forms/rsvp.lunaform", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "forms/rsvp.lunaform").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            "u1",
            "photos",
            "forms/rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
    }
    let (cookie, csrf) = admin_cookie(&app).await;
    files::fail_test_trash_bookkeeping(&entry);
    let uri = format!("/api/v1/drives/photos/files?path=forms%2Frsvp.lunaform&op={op}");
    let first = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    files::clear_test_trash_bookkeeping();
    assert_eq!(first.status(), StatusCode::INTERNAL_SERVER_ERROR);

    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let landed = layout.trash_dir(mount.path()).join(&entry);
    let staged = crate::api::forms::responses_db_for(mount.path(), &landed).unwrap();
    assert!(
        staged.exists(),
        "the answers reached the receipt's entry before the rename"
    );
    assert!(!answers.exists(), "the original path no longer owns them");

    // Another ordinary form takes the original name with its own answers.
    std::fs::write(&form, b"{}").unwrap();
    let replacement_answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&replacement_answers, b"replacement answers").unwrap();
    let receipt_uri = format!("/api/v1/drives/photos/files/delete-receipt?op={op}");
    let replay = call(
        &app,
        json_req(Method::GET, &receipt_uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::OK);
    assert_eq!(std::fs::read(&staged).unwrap(), b"original answers");
    assert_eq!(
        std::fs::read(&replacement_answers).unwrap(),
        b"replacement answers"
    );
    files::clear_test_trash_nonce(op);
}

/// An album home away before the delete is still recorded, so the receipt
/// cannot settle while it holds a membership from the deleted generation.
#[tokio::test]
async fn a_delete_records_an_album_home_that_was_offline_beforehand() {
    let photos_mount = tempfile::tempdir().unwrap();
    let albums_mount = tempfile::tempdir().unwrap();
    std::fs::write(photos_mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(photos_mount.path());
    let prefix = luna_core::marker::pick_prefix(albums_mount.path()).unwrap();
    crate::drives::drive_db::create(
        albums_mount.path(),
        &luna_core::marker::Marker::new("albums", "Albums"),
        &prefix,
    )
    .unwrap();
    {
        let conn = state.db.lock().unwrap();
        crate::db::upsert_drive(
            &conn,
            "albums",
            "Albums",
            "as_is",
            "ext4",
            "sdb",
            albums_mount.path().to_str().unwrap(),
        )
        .unwrap();
    }
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        conn.execute(
            "INSERT INTO albums (id, owner_user_id, name, created_at, cover_path, cover_drive_id) VALUES ('trip', 'u1', 'Trip', 1, 'photo.jpg', 'photos')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at, membership_id) VALUES ('trip', 'photos', 'photo.jpg', 1, 'a-old')",
            [],
        )
        .unwrap();
    }
    // The home goes away before any delete starts.
    {
        let conn = state.db.lock().unwrap();
        conn.execute(
            "UPDATE drives SET state = 'missing' WHERE id = 'albums'",
            [],
        )
        .unwrap();
    }
    let (cookie, csrf) = admin_cookie(&app).await;
    let op = "op-offline-before-delete";
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    let first = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert!(
        !first.status().is_success(),
        "a recorded offline home leaves the receipt pending"
    );
    {
        let conn = state.db.lock().unwrap();
        assert!(
            !crate::db::get_delete_receipt(&conn, op)
                .unwrap()
                .unwrap()
                .completed
        );
    }
    {
        let conn = crate::drives::drive_db::open(photos_mount.path()).unwrap();
        let recorded: String = conn
            .query_row(
                "SELECT album_items FROM photo_cleanup_owners WHERE op_id = ?1",
                [op],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            recorded.contains("albums"),
            "the offline home's work was persisted: {recorded}"
        );
    }
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        let remaining: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM album_items WHERE membership_id = 'a-old'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            remaining, 1,
            "the offline home still owns the old membership"
        );
    }
    {
        let conn = state.db.lock().unwrap();
        conn.execute("UPDATE drives SET state = 'as_is' WHERE id = 'albums'", [])
            .unwrap();
    }
    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::OK);
    let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
    let remaining: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE membership_id = 'a-old'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(remaining, 0, "the recorded membership was purged on replay");
}

/// A home that could not be read when the receipt was captured leaves a marker
/// without a row id. Replay must purge only the deleted generation, not the
/// membership a replacement earned after the home came back.
#[tokio::test]
async fn an_offline_home_replay_keeps_the_replacements_membership() {
    let photos_mount = tempfile::tempdir().unwrap();
    let albums_mount = tempfile::tempdir().unwrap();
    std::fs::write(photos_mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(photos_mount.path());
    let prefix = luna_core::marker::pick_prefix(albums_mount.path()).unwrap();
    crate::drives::drive_db::create(
        albums_mount.path(),
        &luna_core::marker::Marker::new("albums", "Albums"),
        &prefix,
    )
    .unwrap();
    let away = tempfile::tempdir().unwrap();
    let away_path = away.path().join("not-mounted");
    {
        let conn = state.db.lock().unwrap();
        crate::db::upsert_drive(
            &conn,
            "albums",
            "Albums",
            "as_is",
            "ext4",
            "sdb",
            away_path.to_str().unwrap(),
        )
        .unwrap();
        files::note_album_ref_home(&conn, "photos", "photo.jpg", "albums").unwrap();
    }
    let op = "op-offline-home-generation";
    let generation = {
        let proof = files::source_content_at(&photos_mount.path().join("photo.jpg"))
            .unwrap()
            .unwrap();
        {
            let conn = state.db.lock().unwrap();
            files::record_photo_cleanup_owner(&conn, "photos", op, "photo.jpg", Some(&proof))
                .unwrap();
        }
        let conn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
        conn.query_row(
            "SELECT generation FROM photo_cleanup_owners WHERE op_id = ?1",
            [op],
            |row| row.get::<_, String>(0),
        )
        .unwrap()
    };
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        conn.execute(
            "INSERT INTO albums (id, owner_user_id, name, created_at, cover_path, cover_drive_id) VALUES ('trip', 'u1', 'Trip', 1, 'photo.jpg', 'photos')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at, membership_id, generation) VALUES ('trip', 'photos', 'photo.jpg', 1, 'a-old', ?1)",
            [&generation],
        )
        .unwrap();
    }
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    {
        let conn = state.db.lock().unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        let entry_prefix = files::trash_entry_prefix(op);
        let planned =
            files::planned_trash_path(&conn, "photos", "photo.jpg", &entry_prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &user.id,
            "photos",
            "photo.jpg",
            Some(1200),
            &planned,
            &snapshot,
        )
        .unwrap();
        files::delete_to_trash_prefixed(&conn, "photos", "photo.jpg", Some(&entry_prefix)).unwrap();
    }
    {
        let conn = state.db.lock().unwrap();
        conn.execute(
            "UPDATE drives SET mount_point = ?1 WHERE id = 'albums'",
            [albums_mount.path().to_str().unwrap()],
        )
        .unwrap();
    }
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at, membership_id, generation) VALUES ('trip', 'photos', 'photo.jpg', 9, 'a-new', 'replacement-generation')",
            [],
        )
        .unwrap();
    }
    let (cookie, csrf) = admin_cookie(&app).await;
    let replay = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::OK);
    let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
    let old: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE membership_id = 'a-old'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let new: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE membership_id = 'a-new'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(old, 0, "the deleted generation's row was purged");
    assert_eq!(new, 1, "the replacement keeps its membership");
}

/// An unrelated unreadable drive is not an album home of this text file, so
/// it must not turn a landed, receipted delete into a failure.
#[tokio::test]
async fn an_unrelated_unplugged_drive_does_not_block_a_receipted_delete() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("note.txt"), b"a note").unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let away = tempfile::tempdir().unwrap();
    {
        let conn = state.db.lock().unwrap();
        crate::db::upsert_drive(
            &conn,
            "spare",
            "Spare",
            "as_is",
            "ext4",
            "sdz",
            away.path().join("not-mounted").to_str().unwrap(),
        )
        .unwrap();
    }
    let (cookie, csrf) = admin_cookie(&app).await;
    let op = "op-unrelated-drive";
    let uri = format!("/api/v1/drives/photos/files?path=note.txt&op={op}");
    let result = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(result.status(), StatusCode::OK);
    let conn = state.db.lock().unwrap();
    let receipt = crate::db::get_delete_receipt(&conn, op).unwrap().unwrap();
    assert!(receipt.completed);
}

/// If an earlier attempt staged a form's companions at the recorded candidate
/// and stopped before the document rename, a retry in a later second must
/// resume that candidate instead of generating a new one.
#[tokio::test]
async fn a_retry_resumes_the_recorded_candidate_for_staged_form_answers() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"original answers").unwrap();
    let (dir, app) = test_app(mount.path());
    let op = "op-resume-staged-form";
    files::set_test_trash_nonce(op, 1_710_000_700);
    let prefix = files::trash_entry_prefix(op);
    let entry = format!("{prefix}-rsvp.lunaform");
    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let landed = layout.trash_dir(mount.path()).join(&entry);
    crate::api::forms::repath_form_files_named_checked(
        mount.path(),
        &form,
        "rsvp.lunaform",
        mount.path(),
        &landed,
        &entry,
    )
    .unwrap();
    assert!(!answers.exists(), "the earlier attempt staged the answers");
    {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        let planned =
            files::planned_trash_path(&conn, "photos", "forms/rsvp.lunaform", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "forms/rsvp.lunaform").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &user.id,
            "photos",
            "forms/rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
    }
    files::set_test_trash_nonce(op, 1_710_000_900);
    let fresh = files::trash_entry_prefix(op);
    assert_ne!(fresh, prefix, "the retry happens in a later second");
    let (cookie, csrf) = admin_cookie(&app).await;
    let uri = format!("/api/v1/drives/photos/files?path=forms%2Frsvp.lunaform&op={op}");
    let result = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(result.status(), StatusCode::OK);
    let staged = crate::api::forms::responses_db_for(mount.path(), &landed).unwrap();
    assert_eq!(std::fs::read(&staged).unwrap(), b"original answers");
    let fresh_entry = format!("{fresh}-rsvp.lunaform");
    let fresh_landed = layout.trash_dir(mount.path()).join(&fresh_entry);
    let fresh_staged = crate::api::forms::responses_db_for(mount.path(), &fresh_landed).unwrap();
    assert!(!fresh_staged.exists());
    files::clear_test_trash_nonce(op);
}

fn setup_expired_cleanup(
    app_state: &crate::AppState,
    op: &str,
) -> (tempfile::TempDir, std::path::PathBuf) {
    let albums_mount = tempfile::tempdir().unwrap();
    let home = albums_mount.path().to_path_buf();
    let prefix = luna_core::marker::pick_prefix(albums_mount.path()).unwrap();
    crate::drives::drive_db::create(
        albums_mount.path(),
        &luna_core::marker::Marker::new("albums", "Albums"),
        &prefix,
    )
    .unwrap();
    {
        let conn = app_state.db.lock().unwrap();
        crate::db::upsert_drive(
            &conn,
            "albums",
            "Albums",
            "as_is",
            "ext4",
            "sdb",
            home.to_str().unwrap(),
        )
        .unwrap();
        files::note_album_ref_home(&conn, "photos", "photo.jpg", "albums").unwrap();
    }
    let generation = {
        let (root, proof) = {
            let conn = app_state.db.lock().unwrap();
            let root =
                std::path::PathBuf::from(files::drive_root(&conn, "photos").unwrap().mount_point);
            let proof = files::source_content_at(&root.join("photo.jpg"))
                .unwrap()
                .unwrap();
            (root, proof)
        };
        {
            let conn = app_state.db.lock().unwrap();
            files::record_photo_cleanup_owner(&conn, "photos", op, "photo.jpg", Some(&proof))
                .unwrap();
        }
        // The owner payload lives on the source drive, not in the host index.
        let conn = crate::photos::open_drive_db(&root).unwrap();
        conn.query_row(
            "SELECT generation FROM photo_cleanup_owners WHERE op_id = ?1",
            [op],
            |row| row.get::<_, String>(0),
        )
        .unwrap()
    };
    {
        let conn = crate::photos::open_drive_db(&home).unwrap();
        conn.execute(
            "INSERT INTO albums (id, owner_user_id, name, created_at, cover_path, cover_drive_id) VALUES ('trip', 'u1', 'Trip', 1, 'photo.jpg', 'photos')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at, membership_id, generation) VALUES ('trip', 'photos', 'photo.jpg', 1, 'a-old', ?1)",
            [&generation],
        )
        .unwrap();
    }
    {
        let conn = app_state.db.lock().unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        let entry_prefix = files::trash_entry_prefix(op);
        let planned =
            files::planned_trash_path(&conn, "photos", "photo.jpg", &entry_prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &user.id,
            "photos",
            "photo.jpg",
            Some(1200),
            &planned,
            &snapshot,
        )
        .unwrap();
        files::note_pending_photo_cleanup(&conn, op, &user.id, "photos", "photo.jpg").unwrap();
        // The pending row is only written after a landed rename now. Remove
        // the source here to model that landed move: an expired cleanup must
        // never be asked to strip metadata from a photo still at its path.
        let root =
            std::path::PathBuf::from(files::drive_root(&conn, "photos").unwrap().mount_point);
        std::fs::remove_file(root.join("photo.jpg")).unwrap();
        let old = crate::db::now_unix() - 25 * 3600;
        conn.execute(
            "UPDATE delete_receipts SET created_at = ?1, user_id = '', drive_id = '',
                 path = '', trash_path = '', snapshot = '', size = NULL, completed = 0
             WHERE op_id = ?2",
            rusqlite::params![old, op],
        )
        .unwrap();
    }
    (albums_mount, home)
}

/// The receipt lookup must not make an overdue offline cleanup unreachable.
#[tokio::test]
async fn an_expired_receipt_still_processes_pending_cleanup_on_lookup() {
    let photos_mount = tempfile::tempdir().unwrap();
    std::fs::write(photos_mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(photos_mount.path());
    let op = "op-expired-cleanup-lookup";
    let (_albums_dir, albums_mount) = setup_expired_cleanup(&state, op);
    let (cookie, csrf) = admin_cookie(&app).await;
    let uri = format!("/api/v1/drives/photos/files/delete-receipt?op={op}");
    let result = call(
        &app,
        json_req(Method::GET, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(result.status(), StatusCode::NOT_FOUND);
    let conn = state.db.lock().unwrap();
    assert!(files::pending_photo_cleanup(&conn, op).unwrap().is_none());
    drop(conn);
    let conn = crate::photos::open_drive_db(&albums_mount).unwrap();
    let old: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE membership_id = 'a-old'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(old, 0, "the offline home's row was purged after expiry");
}

/// The delete replay refuses an expired id, but its pending album cleanup
/// still runs once the home is available again.
#[tokio::test]
async fn an_expired_receipt_still_processes_pending_cleanup_on_replay() {
    let photos_mount = tempfile::tempdir().unwrap();
    std::fs::write(photos_mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(photos_mount.path());
    let op = "op-expired-cleanup-replay";
    let (_albums_dir, albums_mount) = setup_expired_cleanup(&state, op);
    let (cookie, csrf) = admin_cookie(&app).await;
    let uri = format!("/api/v1/drives/photos/files?path=photo.jpg&op={op}&size=1200");
    let result = call(
        &app,
        json_req(Method::DELETE, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert!(!result.status().is_success());
    let conn = state.db.lock().unwrap();
    assert!(files::pending_photo_cleanup(&conn, op).unwrap().is_none());
    drop(conn);
    let conn = crate::photos::open_drive_db(&albums_mount).unwrap();
    let old: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE membership_id = 'a-old'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(old, 0, "the offline home's row was purged on replay");
}

/// The staging note is the durable source of truth for a form's companions
/// while a collision moves the document between trash candidates.
#[test]
fn trash_form_staging_record_round_trips_and_clears() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    assert!(files::trash_form_staging(&conn, "op").unwrap().is_none());
    files::note_trash_form_staging(&conn, "op", "old-rsvp.lunaform").unwrap();
    assert_eq!(
        files::trash_form_staging(&conn, "op").unwrap().as_deref(),
        Some("old-rsvp.lunaform")
    );
    files::clear_trash_form_staging(&conn, "op").unwrap();
    assert!(files::trash_form_staging(&conn, "op").unwrap().is_none());
    files::clear_trash_form_staging(&conn, "op").unwrap();
}

/// Clearing an operation that never had a pending row must succeed even on a
/// database that never created the lazily written table.
#[test]
fn clearing_an_absent_pending_cleanup_is_a_no_op() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    files::clear_pending_photo_cleanup(&conn, "op-absent").unwrap();
    assert!(
        files::pending_photo_cleanup(&conn, "op-absent")
            .unwrap()
            .is_none()
    );
}

/// Two drives can hold the same relative path with different indexed captures.
/// A generation note keyed only by path would stamp one membership with the
/// other drive's generation.
#[test]
fn album_item_generations_are_keyed_by_drive_and_path() {
    let home = tempfile::tempdir().unwrap();
    let prefix = luna_core::marker::pick_prefix(home.path()).unwrap();
    crate::drives::drive_db::create(
        home.path(),
        &luna_core::marker::Marker::new("albums", "Albums"),
        &prefix,
    )
    .unwrap();
    {
        let conn = crate::photos::open_drive_db(home.path()).unwrap();
        conn.execute(
            "INSERT INTO albums (id, owner_user_id, name, created_at, cover_path, cover_drive_id) VALUES ('trip', 'u1', 'Trip', 1, '', '')",
            [],
        )
        .unwrap();
    }
    let mut generations = std::collections::HashMap::new();
    generations.insert(
        ("d1".to_string(), "photo.jpg".to_string()),
        "gen-1".to_string(),
    );
    generations.insert(
        ("d2".to_string(), "photo.jpg".to_string()),
        "gen-2".to_string(),
    );
    let items = vec![
        ("d1".to_string(), "photo.jpg".to_string()),
        ("d2".to_string(), "photo.jpg".to_string()),
    ];
    crate::photos::add_album_items_with_generation(home.path(), "trip", &items, &generations)
        .unwrap();
    let conn = crate::photos::open_drive_db(home.path()).unwrap();
    for (drive, expected) in [("d1", "gen-1"), ("d2", "gen-2")] {
        let actual: String = conn
            .query_row(
                "SELECT generation FROM album_items WHERE drive_id = ?1 AND path = 'photo.jpg'",
                [drive],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(actual, expected, "drive {drive} kept its own generation");
    }
}

/// The last album membership's home record must be retired, or an unplugged
/// drive that is no longer a home would block a later delete.
#[test]
fn retiring_the_last_membership_forgets_the_album_home() {
    let photos_mount = tempfile::tempdir().unwrap();
    std::fs::write(photos_mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let albums_mount = tempfile::tempdir().unwrap();
    let (_dir, _app, state) = test_app_with_state(photos_mount.path());
    let prefix = luna_core::marker::pick_prefix(albums_mount.path()).unwrap();
    crate::drives::drive_db::create(
        albums_mount.path(),
        &luna_core::marker::Marker::new("albums", "Albums"),
        &prefix,
    )
    .unwrap();
    {
        let conn = state.db.lock().unwrap();
        crate::db::upsert_drive(
            &conn,
            "albums",
            "Albums",
            "as_is",
            "ext4",
            "sdb",
            albums_mount.path().to_str().unwrap(),
        )
        .unwrap();
        files::note_album_ref_home(&conn, "photos", "photo.jpg", "albums").unwrap();
    }
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        conn.execute(
            "INSERT INTO albums (id, owner_user_id, name, created_at, cover_path, cover_drive_id) VALUES ('trip', 'u1', 'Trip', 1, '', '')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at, membership_id) VALUES ('trip', 'photos', 'photo.jpg', 1, 'a-last')",
            [],
        )
        .unwrap();
    }
    {
        let conn = state.db.lock().unwrap();
        let homes: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM photo_album_ref_homes
                 WHERE drive_id = 'photos' AND path = 'photo.jpg' AND home_drive = 'albums'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(homes, 1);
    }
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        conn.execute("DELETE FROM album_items", []).unwrap();
    }
    {
        let conn = state.db.lock().unwrap();
        assert!(
            files::retire_album_ref_home_if_unused(&conn, "albums", "photos", "photo.jpg").unwrap()
        );
        let homes: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM photo_album_ref_homes
                 WHERE drive_id = 'photos' AND path = 'photo.jpg' AND home_drive = 'albums'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(homes, 0, "the stale home record was retired");
    }
}

/// An ordinary Trash entry has no private row. An expired cleanup must still
/// recognise the landed file by the generation recorded before the move and
/// finish its deferred home work.
#[test]
fn an_expired_cleanup_recognises_an_ordinary_trash_entry() {
    let photos_mount = tempfile::tempdir().unwrap();
    std::fs::write(photos_mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, _app, state) = test_app_with_state(photos_mount.path());
    let op = "op-ordinary-trash-cleanup";
    files::set_test_trash_nonce(op, 1_710_000_700);
    let prefix = files::trash_entry_prefix(op);
    let entry = format!("{prefix}-photo.jpg");

    let albums_mount = tempfile::tempdir().unwrap();
    let albums_prefix = luna_core::marker::pick_prefix(albums_mount.path()).unwrap();
    crate::drives::drive_db::create(
        albums_mount.path(),
        &luna_core::marker::Marker::new("albums", "Albums"),
        &albums_prefix,
    )
    .unwrap();
    let (generation, user_id) = {
        let conn = state.db.lock().unwrap();
        crate::db::upsert_drive(
            &conn,
            "albums",
            "Albums",
            "as_is",
            "ext4",
            "sdb",
            albums_mount.path().to_str().unwrap(),
        )
        .unwrap();
        files::note_album_ref_home(&conn, "photos", "photo.jpg", "albums").unwrap();
        let proof = files::source_content_at(&photos_mount.path().join("photo.jpg"))
            .unwrap()
            .unwrap();
        files::record_photo_cleanup_owner(&conn, "photos", op, "photo.jpg", Some(&proof)).unwrap();
        let dconn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
        let generation: String = dconn
            .query_row(
                "SELECT generation FROM photo_cleanup_owners WHERE op_id = ?1",
                [op],
                |row| row.get(0),
            )
            .unwrap();
        (
            generation,
            crate::db::get_user_by_username(&conn, "max")
                .unwrap()
                .unwrap()
                .id,
        )
    };
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        conn.execute(
            "INSERT INTO albums (id, owner_user_id, name, created_at, cover_path, cover_drive_id) VALUES ('trip', 'u1', 'Trip', 1, 'photo.jpg', 'photos')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at, membership_id, generation) VALUES ('trip', 'photos', 'photo.jpg', 1, 'a-old', ?1)",
            [&generation],
        )
        .unwrap();
    }
    {
        let conn = state.db.lock().unwrap();
        files::note_pending_photo_cleanup(&conn, op, &user_id, "photos", "photo.jpg").unwrap();
        files::note_pending_photo_cleanup_entry(&conn, op, &format!(".luna-trash/{entry}"))
            .unwrap();
        files::delete_to_trash_prefixed(&conn, "photos", "photo.jpg", Some(&prefix)).unwrap();
        files::reconcile_pending_photo_cleanup(&conn, "photos", op).unwrap();
        assert!(files::pending_photo_cleanup(&conn, op).unwrap().is_none());
    }
    let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
    let old: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE membership_id = 'a-old'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(old, 0, "the ordinary photo's cleanup ran");
    files::clear_test_trash_nonce(op);
}

/// A home that comes back must settle an expired cleanup even after the client
/// has dropped the operation id. The sweep does not need a probe from the UI.
#[test]
fn a_sweep_settles_an_expired_cleanup_without_a_client_id() {
    let photos_mount = tempfile::tempdir().unwrap();
    std::fs::write(photos_mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, _app, state) = test_app_with_state(photos_mount.path());
    let op = "op-sweep-cleanup";
    let (_albums_dir, albums_mount) = setup_expired_cleanup(&state, op);
    {
        let conn = state.db.lock().unwrap();
        let settled = files::reconcile_pending_photo_work(&conn).unwrap().settled;
        assert!(settled >= 1);
        assert!(files::pending_photo_cleanup(&conn, op).unwrap().is_none());
    }
    let conn = crate::photos::open_drive_db(&albums_mount).unwrap();
    let old: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE membership_id = 'a-old'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(old, 0, "the sweep purged the returned home's membership");
}

/// A partial sweep must say so instead of answering success. The caller keeps
/// retrying while a row is still pending.
#[test]
fn a_sweep_reports_retry_when_an_item_cannot_settle() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let op = "op-retry-needed";
    let conn = state.db.lock().unwrap();
    files::note_pending_photo_cleanup(&conn, op, "u1", "photos", "..").unwrap();
    let swept = files::reconcile_pending_photo_work(&conn).unwrap();
    assert_eq!(swept.settled, 0);
    assert!(swept.retry_needed, "the pending row needs another pass");
    assert!(files::pending_photo_cleanup(&conn, op).unwrap().is_some());
}

/// A purge only certifies a cleanup when the entry still holds the file the
/// receipt recorded. A path match alone would certify an unrelated collision.
#[test]
fn purge_notes_only_a_verified_landing() {
    let photos_mount = tempfile::tempdir().unwrap();
    let photo = photos_mount.path().join("photo.jpg");
    std::fs::write(&photo, vec![b'a'; 1200]).unwrap();
    let (_dir, _app, state) = test_app_with_state(photos_mount.path());
    let op = "op-purge-verified";
    let entry = ".luna-trash/1-photo.jpg";
    {
        let conn = state.db.lock().unwrap();
        files::note_pending_photo_cleanup(&conn, op, "u1", "photos", "photo.jpg").unwrap();
        files::note_pending_photo_cleanup_entry(&conn, op, entry).unwrap();
        files::record_photo_cleanup_owner(&conn, "photos", op, "photo.jpg", None).unwrap();
    }
    let trash = crate::drives::layout::Layout::detect(photos_mount.path())
        .unwrap()
        .trash_dir(photos_mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let landed = trash.join("1-photo.jpg");
    std::fs::write(&landed, b"an unrelated file").unwrap();
    {
        let conn = state.db.lock().unwrap();
        files::note_landed_cleanups_for_purge(&conn, "photos", entry, None).unwrap();
        assert!(
            !files::pending_photo_cleanup(&conn, op)
                .unwrap()
                .unwrap()
                .move_landed,
            "the unrelated entry did not prove this move landed"
        );
    }
    // Renaming the recorded file keeps its inode and mtime, so the entry now
    // matches the generation captured before the move.
    std::fs::rename(&photo, &landed).unwrap();
    {
        let conn = state.db.lock().unwrap();
        files::note_landed_cleanups_for_purge(&conn, "photos", entry, None).unwrap();
        assert!(
            files::pending_photo_cleanup(&conn, op)
                .unwrap()
                .unwrap()
                .move_landed,
            "the verified entry proved the move landed"
        );
    }
}

/// Evicting a thumbnail must advance the revision that a conditional cache
/// fill checks, so a read started before the eviction cannot refill the slot.
#[test]
fn a_replaced_thumbnail_advances_the_cache_revision() {
    let before = crate::photos::thumb_cache_revision("photos", "x.jpg");
    crate::photos::thumb_replaced("photos", "x.jpg");
    assert_eq!(
        crate::photos::thumb_cache_revision("photos", "x.jpg"),
        before + 1
    );
}

/// An expired pending row is a cleanup note for a move that landed, not a
/// licence to strip a photo that never left its path. A failed rename can
/// leave the row behind; the guard must keep the live favorites and memberships.
#[tokio::test]
async fn an_expired_cleanup_does_not_strip_a_photo_that_never_moved() {
    let photos_mount = tempfile::tempdir().unwrap();
    std::fs::write(photos_mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(photos_mount.path());
    let op = "op-never-moved";
    let albums_mount = tempfile::tempdir().unwrap();
    let prefix = luna_core::marker::pick_prefix(albums_mount.path()).unwrap();
    crate::drives::drive_db::create(
        albums_mount.path(),
        &luna_core::marker::Marker::new("albums", "Albums"),
        &prefix,
    )
    .unwrap();
    // Registration creates "max"; the receipt below needs that user's id.
    let (cookie, csrf) = admin_cookie(&app).await;
    let user_id = {
        let conn = state.db.lock().unwrap();
        crate::db::upsert_drive(
            &conn,
            "albums",
            "Albums",
            "as_is",
            "ext4",
            "sdb",
            albums_mount.path().to_str().unwrap(),
        )
        .unwrap();
        files::note_album_ref_home(&conn, "photos", "photo.jpg", "albums").unwrap();
        crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap()
            .id
    };
    {
        let conn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
        conn.execute(
            "INSERT INTO favorites (user_id, path, created_at, membership_id) VALUES ('u1', 'photo.jpg', 1, 'm-live')",
            [],
        )
        .unwrap();
    }
    let generation = {
        // A real proof makes the recorded generation carry the content hash,
        // exactly like a listing row's. The guard must still recognise the
        // live file from its metadata alone.
        let proof = files::source_content_at(&photos_mount.path().join("photo.jpg"))
            .unwrap()
            .unwrap();
        {
            let conn = state.db.lock().unwrap();
            files::record_photo_cleanup_owner(&conn, "photos", op, "photo.jpg", Some(&proof))
                .unwrap();
        }
        // The owner payload lives on the source drive, not in the host index.
        let conn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
        conn.query_row(
            "SELECT generation FROM photo_cleanup_owners WHERE op_id = ?1",
            [op],
            |row| row.get::<_, String>(0),
        )
        .unwrap()
    };
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        conn.execute(
            "INSERT INTO albums (id, owner_user_id, name, created_at, cover_path, cover_drive_id) VALUES ('trip', 'u1', 'Trip', 1, 'photo.jpg', 'photos')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at, membership_id, generation) VALUES ('trip', 'photos', 'photo.jpg', 1, 'a-live', ?1)",
            [&generation],
        )
        .unwrap();
    }
    {
        let conn = state.db.lock().unwrap();
        let planned = files::planned_trash_path(&conn, "photos", "photo.jpg", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &user_id,
            "photos",
            "photo.jpg",
            Some(1200),
            &planned,
            &snapshot,
        )
        .unwrap();
        files::note_pending_photo_cleanup(&conn, op, &user_id, "photos", "photo.jpg").unwrap();
        let old = crate::db::now_unix() - 25 * 3600;
        conn.execute(
            "UPDATE delete_receipts SET created_at = ?1 WHERE op_id = ?2",
            rusqlite::params![old, op],
        )
        .unwrap();
    }
    // The source is still at its original path: the rename never landed.
    assert!(photos_mount.path().join("photo.jpg").exists());
    let uri = format!("/api/v1/drives/photos/files/delete-receipt?op={op}");
    let result = call(
        &app,
        json_req(Method::GET, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(result.status(), StatusCode::NOT_FOUND);
    let conn = state.db.lock().unwrap();
    assert!(files::pending_photo_cleanup(&conn, op).unwrap().is_none());
    drop(conn);
    let conn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
    let live: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM favorites WHERE membership_id = 'm-live'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(live, 1, "the live photo kept its favorite");
    let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
    let live: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE membership_id = 'a-live'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(live, 1, "the live photo kept its album membership");
}

/// The fresh URL after a reindex carries a new generation, but the full-size
/// RAM cache only knows drive and path. A reindex must evict the old bytes or
/// that URL would still be answered with the previous picture.
#[test]
fn a_reindex_evicts_the_cached_thumbnail_bytes() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let path = mount.path().join("photo.png");
    image::RgbaImage::from_pixel(800, 600, image::Rgba([200, 10, 10, 255]))
        .save(&path)
        .unwrap();
    crate::photos::index_one("photos", mount.path(), "photo.png")
        .unwrap()
        .unwrap();
    let thumb_path = crate::photos::thumb_path(mount.path(), "photos", "photo.png").unwrap();
    crate::photos::ensure_thumb(&path, &thumb_path, "image").unwrap();
    let bytes = std::fs::read(&thumb_path).unwrap();
    state.ram_cache.put_thumb("photos", "photo.png", bytes, 1);
    assert!(state.ram_cache.get_thumb("photos", "photo.png").is_some());
    let before = crate::photos::indexed_generation(mount.path(), "photo.png").unwrap();
    image::RgbaImage::from_pixel(800, 600, image::Rgba([10, 200, 10, 255]))
        .save(&path)
        .unwrap();
    crate::photos::index_one_meta("photos", mount.path(), "photo.png")
        .unwrap()
        .unwrap();
    let after = crate::photos::indexed_generation(mount.path(), "photo.png").unwrap();
    assert_ne!(before, after, "the reindex published a fresh generation");
    assert!(
        state.ram_cache.get_thumb("photos", "photo.png").is_none(),
        "the new generation must not reuse the old bytes"
    );
}

/// A reindex invalidates the preview on disk; the listing URL must change too
/// so the browser cannot keep showing the old picture for an hour.
#[test]
fn thumbnails_carry_the_indexed_generation_in_their_url() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, _state) = test_app_with_state(mount.path());
    let path = mount.path().join("photo.png");
    image::RgbaImage::from_pixel(800, 600, image::Rgba([200, 10, 10, 255]))
        .save(&path)
        .unwrap();
    let first = crate::photos::index_one("photos", mount.path(), "photo.png")
        .unwrap()
        .unwrap();
    assert!(first.thumb.contains("gen="), "{:?}", first.thumb);
    image::RgbaImage::from_pixel(800, 600, image::Rgba([10, 200, 10, 255]))
        .save(&path)
        .unwrap();
    crate::photos::index_one_meta("photos", mount.path(), "photo.png")
        .unwrap()
        .unwrap();
    let page = crate::photos::list_photos(
        &[("photos".to_string(), mount.path().to_path_buf())],
        None,
        &crate::photos::ListFilter::default(),
        10,
        0,
    )
    .unwrap();
    let second = page
        .items
        .iter()
        .find(|photo| photo.path == "photo.png")
        .unwrap();
    assert_ne!(second.generation, first.generation);
    assert!(second.thumb.contains("gen="));
    assert_ne!(second.thumb, first.thumb, "the cached URL changed");
}

/// A disk thumbnail request carrying an old generation must not be answered
/// with bytes or a validator: both would keep a replacement's picture under
/// the URL the browser still holds.
#[test]
fn a_stale_thumbnail_generation_is_not_accepted() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, _state) = test_app_with_state(mount.path());
    let path = mount.path().join("photo.png");
    image::RgbaImage::from_pixel(8, 8, image::Rgba([1, 2, 3, 255]))
        .save(&path)
        .unwrap();
    crate::photos::index_one("photos", mount.path(), "photo.png")
        .unwrap()
        .unwrap();
    let current = crate::photos::indexed_generation(mount.path(), "photo.png").unwrap();
    assert!(crate::api::photos::requested_generation_matches(
        mount.path(),
        "photo.png",
        Some(&current)
    ));
    assert!(!crate::api::photos::requested_generation_matches(
        mount.path(),
        "photo.png",
        Some("stale")
    ));
    assert!(crate::api::photos::requested_generation_matches(
        mount.path(),
        "photo.png",
        None
    ));
}

/// A verified rename carries album memberships and covers across homes, and
/// advances the host index's home note that delete snapshots read.
#[test]
fn a_verified_rename_moves_album_memberships_and_covers_in_each_home() {
    let photos_mount = tempfile::tempdir().unwrap();
    let albums_mount = tempfile::tempdir().unwrap();
    std::fs::write(photos_mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let (_dir, _app, state) = test_app_with_state(photos_mount.path());
    let photo = crate::photos::index_one("photos", photos_mount.path(), "photo.jpg")
        .unwrap()
        .unwrap();
    let prefix = luna_core::marker::pick_prefix(albums_mount.path()).unwrap();
    crate::drives::drive_db::create(
        albums_mount.path(),
        &luna_core::marker::Marker::new("albums", "Albums"),
        &prefix,
    )
    .unwrap();
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        conn.execute(
            "INSERT INTO albums (id, owner_user_id, name, created_at, cover_path, cover_drive_id) VALUES ('trip', 'u1', 'Trip', 1, 'photo.jpg', 'photos')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at, membership_id, generation) VALUES ('trip', 'photos', 'photo.jpg', 1, 'a-old', ?1)",
            [&photo.generation],
        )
        .unwrap();
    }
    {
        let conn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
        files::note_album_ref_home_root(
            &conn,
            "photo.jpg",
            "albums",
            albums_mount.path().to_str().unwrap(),
            "trip",
            &photo.generation,
        )
        .unwrap();
        let host = state.db.lock().unwrap();
        files::note_album_ref_home(&host, "photos", "photo.jpg", "albums").unwrap();
    }
    std::fs::rename(
        photos_mount.path().join("photo.jpg"),
        photos_mount.path().join("moved.jpg"),
    )
    .unwrap();
    crate::photos::rename_indexed_path(photos_mount.path(), "photos", "photo.jpg", "moved.jpg")
        .unwrap();
    let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
    let path: String = conn
        .query_row(
            "SELECT path FROM album_items WHERE membership_id = 'a-old'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let cover: String = conn
        .query_row(
            "SELECT cover_path FROM albums WHERE id = 'trip'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(path, "moved.jpg", "the membership followed the rename");
    assert_eq!(cover, "moved.jpg", "the album cover followed the rename");
    {
        let host = state.db.lock().unwrap();
        let host_path: String = host
            .query_row(
                "SELECT path FROM photo_album_ref_homes
                 WHERE drive_id = 'photos' AND home_drive = 'albums'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(host_path, "moved.jpg", "the host note followed the rename");
    }
    let moved_generation: String = {
        let conn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
        conn.query_row(
            "SELECT generation FROM photos WHERE path = 'moved.jpg'",
            [],
            |row| row.get(0),
        )
        .unwrap()
    };
    let membership_generation: String = conn
        .query_row(
            "SELECT generation FROM album_items WHERE membership_id = 'a-old'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        membership_generation, moved_generation,
        "the membership carries the new generation, not the old one"
    );
    let recorded_generation: String = {
        let conn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
        conn.query_row(
            "SELECT generation FROM photo_album_ref_homes
             WHERE path = 'moved.jpg' AND home_drive = 'albums'",
            [],
            |row| row.get(0),
        )
        .unwrap()
    };
    assert_eq!(recorded_generation, moved_generation);
}

/// A home that is away during a verified rename must keep its membership at
/// the old path and stay recorded there. Once the home returns, the sweep
/// moves the membership and the recorded path forward without a client id.
#[test]
fn a_rename_with_an_away_album_home_is_pending_then_replayed() {
    let photos_mount = tempfile::tempdir().unwrap();
    std::fs::write(photos_mount.path().join("photo.jpg"), vec![b'a'; 1200]).unwrap();
    let albums_mount = tempfile::tempdir().unwrap();
    let (_dir, _app, state) = test_app_with_state(photos_mount.path());
    let photo = crate::photos::index_one("photos", photos_mount.path(), "photo.jpg")
        .unwrap()
        .unwrap();
    let prefix = luna_core::marker::pick_prefix(albums_mount.path()).unwrap();
    crate::drives::drive_db::create(
        albums_mount.path(),
        &luna_core::marker::Marker::new("albums", "Albums"),
        &prefix,
    )
    .unwrap();
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        conn.execute(
            "INSERT INTO albums (id, owner_user_id, name, created_at, cover_path, cover_drive_id) VALUES ('trip', 'u1', 'Trip', 1, 'photo.jpg', 'photos')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at, membership_id, generation) VALUES ('trip', 'photos', 'photo.jpg', 1, 'a-away', ?1)",
            [&photo.generation],
        )
        .unwrap();
    }
    {
        let conn = state.db.lock().unwrap();
        crate::db::upsert_drive(
            &conn,
            "albums",
            "Albums",
            "missing",
            "ext4",
            "sdb",
            albums_mount.path().join("offline").to_str().unwrap(),
        )
        .unwrap();
    }
    {
        let conn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
        files::note_album_ref_home_root(
            &conn,
            "photo.jpg",
            "albums",
            albums_mount.path().join("offline").to_str().unwrap(),
            "trip",
            &photo.generation,
        )
        .unwrap();
    }
    std::fs::rename(
        photos_mount.path().join("photo.jpg"),
        photos_mount.path().join("moved.jpg"),
    )
    .unwrap();
    crate::photos::rename_indexed_path(photos_mount.path(), "photos", "photo.jpg", "moved.jpg")
        .unwrap();
    {
        let conn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
        let pending = files::pending_album_ref_renames(&conn).unwrap();
        assert_eq!(pending.len(), 1, "the away home stayed pending");
        let recorded: String = conn
            .query_row(
                "SELECT path FROM photo_album_ref_homes WHERE home_drive = 'albums'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(recorded, "photo.jpg", "the recorded path was not advanced");
    }
    {
        let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
        let path: String = conn
            .query_row(
                "SELECT path FROM album_items WHERE membership_id = 'a-away'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(path, "photo.jpg", "the away home kept the old membership");
    }
    {
        let conn = state.db.lock().unwrap();
        crate::db::upsert_drive(
            &conn,
            "albums",
            "Albums",
            "as_is",
            "ext4",
            "sdb",
            albums_mount.path().to_str().unwrap(),
        )
        .unwrap();
        let swept = files::reconcile_pending_album_ref_renames(&conn, "photos").unwrap();
        assert_eq!(swept.settled, 1);
    }
    {
        let conn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
        assert!(files::pending_album_ref_renames(&conn).unwrap().is_empty());
        let recorded: String = conn
            .query_row(
                "SELECT path FROM photo_album_ref_homes WHERE home_drive = 'albums'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            recorded, "moved.jpg",
            "the recorded path advanced on replay"
        );
    }
    let conn = crate::photos::open_drive_db(albums_mount.path()).unwrap();
    let path: String = conn
        .query_row(
            "SELECT path FROM album_items WHERE membership_id = 'a-away'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        path, "moved.jpg",
        "the returning home's membership was moved"
    );
}

/// A collision moves companions between candidates. The journal keeps both
/// ends so a retry that resumes before the transfer finishes knows where the
/// answers still are, and completing it collapses the row to one entry.
#[test]
fn trash_form_staging_journals_both_ends_of_a_transfer() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    files::note_trash_form_staging_transfer(&conn, "op", "old-rsvp.lunaform", "1-rsvp.lunaform")
        .unwrap();
    let pair = files::trash_form_staging_pair(&conn, "op")
        .unwrap()
        .unwrap();
    assert_eq!(pair.0, "old-rsvp.lunaform", "the source is recoverable");
    assert_eq!(pair.1, "1-rsvp.lunaform", "the candidate is recorded");
    files::note_trash_form_staging_transfer(&conn, "op", "1-rsvp.lunaform", "1-rsvp.lunaform")
        .unwrap();
    let pair = files::trash_form_staging_pair(&conn, "op")
        .unwrap()
        .unwrap();
    assert_eq!(pair.0, pair.1, "a completed transfer has one location");
}

/// A crash between the uploads move and the answers move leaves a form's
/// companions at different endpoints. Replay must finish the answer from the
/// live form while leaving the already-landed uploads alone.
#[tokio::test]
async fn a_split_form_sidecar_transfer_replays_each_companion() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    // Adopting the drive lays down the marker the sidecar paths are derived
    // from, so resolve them only after the app is set up.
    let (dir, app, _state) = test_app_with_state(mount.path());
    let answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"original answers").unwrap();
    let uploads = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("upload.txt"), b"attachment").unwrap();

    let op = "op-split-form-sidecars";
    files::set_test_trash_nonce(op, 1_710_000_700);
    let prefix = files::trash_entry_prefix(op);
    let entry = format!("{prefix}-rsvp.lunaform");
    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    // The interrupted move renamed straight into Trash, so the directory must
    // exist before the raw rename below.
    std::fs::create_dir_all(&trash).unwrap();
    let landed = trash.join(&entry);
    // Registration creates "max"; begin_delete_receipt needs that user's id.
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let planned =
            files::planned_trash_path(&conn, "photos", "forms/rsvp.lunaform", &prefix).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "forms/rsvp.lunaform").unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &user.id,
            "photos",
            "forms/rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        files::note_trash_form_staging(&conn, op, &entry).unwrap();
        files::note_trash_form_staging_sidecar_paths(&conn, op, Some(&landed), Some(&form))
            .unwrap();
    }
    // The interrupted attempt renamed the document and moved the uploads to
    // the landed entry, but stopped before the answers database moved. The
    // ordinary Trash helper moves both companions, so set that state up by
    // hand instead.
    let landed_uploads = crate::api::forms::files_dir_for(mount.path(), &landed).unwrap();
    std::fs::rename(&form, &landed).unwrap();
    std::fs::rename(&uploads, &landed_uploads).unwrap();
    assert!(answers.exists());

    let uri = format!("/api/v1/drives/photos/files/delete-receipt?op={op}");
    let replay = call(
        &app,
        json_req(Method::GET, &uri, "", Some(&cookie), Some(&csrf)),
    )
    .await;
    assert_eq!(replay.status(), StatusCode::OK);

    let staged_answers = crate::api::forms::responses_db_for(mount.path(), &landed).unwrap();
    assert_eq!(std::fs::read(&staged_answers).unwrap(), b"original answers");
    assert!(!answers.exists(), "the answer source is empty after replay");
    assert!(
        landed_uploads.join("upload.txt").exists(),
        "the uploads stayed at the landed entry"
    );
    files::clear_test_trash_nonce(op);
}

/// A staged form delete is still in flight until its move is resolved. New
/// submissions must not open a fresh answers database at the live path: replay
/// would treat the staged database as the only one and retire the new answers.
/// The guard lives on the staging row, so pruning the receipt cannot reopen
/// intake while the companions are still staged.
#[test]
fn staged_form_delete_blocks_new_answers() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let op = "op-staged-form-intake";
    let pending = |conn: &rusqlite::Connection, drive: &str| {
        files::form_delete_staging_pending(conn, drive, "rsvp.lunaform", None)
    };
    {
        let conn = state.db.lock().unwrap();
        assert!(!pending(&conn, "photos").unwrap());
        crate::db::begin_delete_receipt(&conn, op, "u1", "photos", "rsvp.lunaform", None, "")
            .unwrap();
        files::note_trash_form_staging_state(
            &conn,
            op,
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            "1-rsvp.lunaform",
            None,
            None,
            &[],
        )
        .unwrap();
        assert!(pending(&conn, "photos").unwrap());
        assert!(!pending(&conn, "albums").unwrap());
        // Simulate the receipt's identity being pruned at expiry. The staging
        // row still names the drive and path, so intake stays closed.
        conn.execute(
            "UPDATE delete_receipts SET user_id = '', drive_id = '', path = '', trash_path = '' WHERE op_id = ?1",
            [op],
        )
        .unwrap();
        assert!(pending(&conn, "photos").unwrap());
        files::clear_trash_form_staging(&conn, op).unwrap();
        assert!(!pending(&conn, "photos").unwrap());
        // The operation that owns the row can retry while it is still staged;
        // another operation cannot.
        files::note_trash_form_staging_state(
            &conn,
            op,
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            "1-rsvp.lunaform",
            None,
            None,
            &[],
        )
        .unwrap();
        assert!(
            !files::form_delete_staging_pending(&conn, "photos", "rsvp.lunaform", Some(op))
                .unwrap()
        );
        assert!(
            files::form_delete_staging_pending(&conn, "photos", "rsvp.lunaform", Some("other"))
                .unwrap()
        );
        crate::db::finish_delete_receipt(&conn, op, ".luna-trash/1-rsvp.lunaform").unwrap();
        assert!(
            pending(&conn, "photos").unwrap(),
            "intake follows the staging row, not the receipt"
        );
        files::clear_trash_form_staging(&conn, op).unwrap();
        assert!(
            !pending(&conn, "photos").unwrap(),
            "intake reopens once the move is resolved"
        );
    }
}

/// The browser editor replaces the whole answers database. It must refuse
/// while a staged delete owns that path, or replay would retire the save as
/// a racing copy and keep the staged database instead.
#[tokio::test]
async fn a_staged_form_refuses_a_sqlite_editor_save() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), b"{}").unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = state.db.lock().unwrap();
        files::note_trash_form_staging_state(
            &conn,
            "op-editor-staged",
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            "1-rsvp.lunaform",
            None,
            None,
            &[],
        )
        .unwrap();
    }
    let mut req = HttpReq::builder()
        .method(Method::PUT)
        .uri("/api/v1/forms/sqlite?drive_id=photos&path=rsvp.lunaform&revision=0")
        .header("content-type", "application/octet-stream")
        .header("cookie", cookie)
        .header("x-csrf-token", csrf)
        .body(Body::from("a replacement answers database"))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, req).await;
    assert_eq!(
        res.status(),
        StatusCode::CONFLICT,
        "the editor cannot acknowledge a save that replay would discard"
    );
}

/// A staged move nobody can retry must not keep the live form blocked for
/// ever. Once the receipt is past its window, the staged answers go back to
/// the verified source form and the guard is released.
#[test]
fn an_expired_staged_form_delete_restores_its_answers() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let op = "expired-staged-form";
    let user = "u1";
    let entry = "1-rsvp.lunaform";
    let planned = format!("{}/{}", files::TRASH_API_ALIAS, entry);
    let live = mount.path().join("rsvp.lunaform");
    let live_answers = crate::api::forms::responses_db_for(mount.path(), &live).unwrap();
    std::fs::write(&live_answers, b"original answers").unwrap();
    let trash = crate::drives::layout::Layout::detect(mount.path())
        .unwrap()
        .trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let landed = trash.join(entry);
    let staged_answers = crate::api::forms::responses_db_for(mount.path(), &landed).unwrap();
    std::fs::create_dir_all(staged_answers.parent().unwrap()).unwrap();
    std::fs::rename(&live_answers, &staged_answers).unwrap();
    let snapshot = {
        let conn = state.db.lock().unwrap();
        files::trash_move_snapshot(&conn, "photos", "rsvp.lunaform").unwrap()
    };
    {
        let conn = state.db.lock().unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            user,
            "photos",
            "rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        files::note_pending_photo_cleanup(&conn, op, user, "photos", "rsvp.lunaform").unwrap();
        files::note_pending_photo_cleanup_entry(&conn, op, &planned).unwrap();
        files::note_trash_form_staging_state(
            &conn,
            op,
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            entry,
            Some(&landed),
            Some(&landed),
            &[landed.clone()],
        )
        .unwrap();
        assert!(
            files::form_delete_staging_pending(&conn, "photos", "rsvp.lunaform", None).unwrap()
        );
        conn.execute(
            "UPDATE delete_receipts SET created_at = ?1 WHERE op_id = ?2",
            rusqlite::params![crate::db::now_unix() - 25 * 3600, op],
        )
        .unwrap();
    }
    {
        let conn = state.db.lock().unwrap();
        assert!(files::reconcile_expired_form_staging(&conn, op, user).unwrap());
        assert!(
            !files::form_delete_staging_pending(&conn, "photos", "rsvp.lunaform", None).unwrap(),
            "the staged form no longer blocks new answers or deletes"
        );
    }
    assert_eq!(std::fs::read(&live_answers).unwrap(), b"original answers");
    assert!(!staged_answers.exists(), "the staged copy moved back");
    assert!(live.is_file(), "the document was never moved");
}

/// A crash after a companion moved to the Trash entry but before its journaled
/// source was updated must not strand it there. The document moves last, so
/// recovery has to check the destination the staging row recorded even while
/// the document is still live.
#[test]
fn recovery_restores_companions_staged_at_the_recorded_destination() {
    let mount = tempfile::tempdir().unwrap();
    let live = mount.path().join("rsvp.lunaform");
    std::fs::write(&live, b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let op = "expired-staged-form-late-journal";
    let user = "u1";
    let entry = "1-rsvp.lunaform";
    let planned = format!("{}/{}", files::TRASH_API_ALIAS, entry);
    let live_answers = crate::api::forms::responses_db_for(mount.path(), &live).unwrap();
    std::fs::write(&live_answers, b"original answers").unwrap();
    let live_uploads = crate::api::forms::files_dir_for(mount.path(), &live).unwrap();
    std::fs::create_dir_all(&live_uploads).unwrap();
    std::fs::write(live_uploads.join("upload.txt"), b"attachment").unwrap();
    let trash = crate::drives::layout::Layout::detect(mount.path())
        .unwrap()
        .trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let landed = trash.join(entry);
    let staged_answers = crate::api::forms::responses_db_for(mount.path(), &landed).unwrap();
    let staged_uploads = crate::api::forms::files_dir_for(mount.path(), &landed).unwrap();
    std::fs::create_dir_all(staged_answers.parent().unwrap()).unwrap();
    std::fs::rename(&live_answers, &staged_answers).unwrap();
    std::fs::rename(&live_uploads, &staged_uploads).unwrap();
    let snapshot = {
        let conn = state.db.lock().unwrap();
        files::trash_move_snapshot(&conn, "photos", "rsvp.lunaform").unwrap()
    };
    {
        let conn = state.db.lock().unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            user,
            "photos",
            "rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        files::note_pending_photo_cleanup(&conn, op, user, "photos", "rsvp.lunaform").unwrap();
        files::note_pending_photo_cleanup_entry(&conn, op, &planned).unwrap();
        // Both companions are at the entry, but the daemon stopped before it
        // could record the moves: the journal still names the live form.
        files::note_trash_form_staging_state(
            &conn,
            op,
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            entry,
            Some(&live),
            Some(&live),
            &[live.clone()],
        )
        .unwrap();
        conn.execute(
            "UPDATE delete_receipts SET created_at = ?1 WHERE op_id = ?2",
            rusqlite::params![crate::db::now_unix() - 25 * 3600, op],
        )
        .unwrap();
        assert!(
            files::reconcile_expired_form_staging(&conn, op, user).unwrap(),
            "the companions at the recorded destination were restored"
        );
        assert!(files::trash_form_staging(&conn, op).unwrap().is_none());
    }
    assert_eq!(std::fs::read(&live_answers).unwrap(), b"original answers");
    assert_eq!(
        std::fs::read(live_uploads.join("upload.txt")).unwrap(),
        b"attachment"
    );
    assert!(!staged_answers.exists());
    assert!(!staged_uploads.exists());
    assert!(live.is_file(), "the document never moved");
}

/// An unreadable uploads path is not proof the companion is absent. Recovery
/// must keep the journal instead of treating a lookup error as a missing
/// folder and releasing a form whose answers may still be staged.
#[test]
fn recovery_keeps_the_journal_when_an_uploads_lookup_fails() {
    let mount = tempfile::tempdir().unwrap();
    let live = mount.path().join("rsvp.lunaform");
    std::fs::write(&live, b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let op = "expired-staged-form-unreadable-uploads";
    let user = "u1";
    let entry = "1-rsvp.lunaform";
    let planned = format!("{}/{}", files::TRASH_API_ALIAS, entry);
    let answers = crate::api::forms::responses_db_for(mount.path(), &live).unwrap();
    std::fs::write(&answers, b"original answers").unwrap();
    // A self-referential symlink in an intermediate component makes the
    // uploads lookup fail with ELOOP instead of NotFound, standing in for a
    // path that cannot be read right now.
    let loop_dir = mount.path().join("loop");
    std::fs::create_dir_all(&loop_dir).unwrap();
    std::os::unix::fs::symlink("loop", loop_dir.join("loop")).unwrap();
    let unreadable_form = loop_dir.join("loop").join("rsvp.lunaform");
    let snapshot = {
        let conn = state.db.lock().unwrap();
        files::trash_move_snapshot(&conn, "photos", "rsvp.lunaform").unwrap()
    };
    {
        let conn = state.db.lock().unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            user,
            "photos",
            "rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        files::note_pending_photo_cleanup(&conn, op, user, "photos", "rsvp.lunaform").unwrap();
        files::note_pending_photo_cleanup_entry(&conn, op, &planned).unwrap();
        files::note_trash_form_staging_state(
            &conn,
            op,
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            entry,
            Some(&unreadable_form),
            Some(&live),
            &[live.clone()],
        )
        .unwrap();
        conn.execute(
            "UPDATE delete_receipts SET created_at = ?1 WHERE op_id = ?2",
            rusqlite::params![crate::db::now_unix() - 25 * 3600, op],
        )
        .unwrap();
        assert!(
            files::reconcile_expired_form_staging(&conn, op, user).is_err(),
            "an unreadable companion path is not a completed recovery"
        );
        assert!(
            files::trash_form_staging(&conn, op).unwrap().is_some(),
            "the journal survives until the path can be checked again"
        );
        assert!(
            files::form_delete_staging_pending(&conn, "photos", "rsvp.lunaform", None).unwrap()
        );
    }
    assert!(answers.is_file(), "the live answers were left alone");
}

/// A Trash entry whose lookup fails with something other than NotFound is not
/// proof that the document never landed. Recovery must keep the journal and
/// the staging guard instead of releasing a form whose companions may still
/// be at that entry.
#[test]
fn recovery_keeps_the_journal_when_the_trash_lookup_fails() {
    let mount = tempfile::tempdir().unwrap();
    let live = mount.path().join("rsvp.lunaform");
    std::fs::write(&live, b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let op = "expired-staged-form-unreadable-trash";
    let user = "u1";
    let entry = "1-rsvp.lunaform";
    let planned = format!("{}/{}", files::TRASH_API_ALIAS, entry);
    let trash = crate::drives::layout::Layout::detect(mount.path())
        .unwrap()
        .trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let landed = trash.join(entry);
    // A self-referential symlink makes canonicalization fail with an I/O error
    // instead of NotFound. It stands in for a Trash path that is temporarily
    // unreadable after the document landed.
    std::os::unix::fs::symlink(entry, &landed).unwrap();
    let snapshot = {
        let conn = state.db.lock().unwrap();
        files::trash_move_snapshot(&conn, "photos", "rsvp.lunaform").unwrap()
    };
    {
        let conn = state.db.lock().unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            user,
            "photos",
            "rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        files::note_pending_photo_cleanup(&conn, op, user, "photos", "rsvp.lunaform").unwrap();
        files::note_pending_photo_cleanup_entry(&conn, op, &planned).unwrap();
        files::note_trash_form_staging_state(
            &conn,
            op,
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            entry,
            Some(&landed),
            Some(&landed),
            &[landed.clone()],
        )
        .unwrap();
        conn.execute(
            "UPDATE delete_receipts SET created_at = ?1 WHERE op_id = ?2",
            rusqlite::params![crate::db::now_unix() - 25 * 3600, op],
        )
        .unwrap();
        assert!(
            files::reconcile_expired_form_staging(&conn, op, user).is_err(),
            "an unreadable Trash entry is not a completed recovery"
        );
        assert!(
            files::trash_form_staging(&conn, op).unwrap().is_some(),
            "the journal survives until the entry can be checked again"
        );
        assert!(
            files::form_delete_staging_pending(&conn, "photos", "rsvp.lunaform", None).unwrap()
        );
    }
}

/// An upload that recreated the live folder while the delete was staged must
/// not make recovery believe the companions already came back. Both folders
/// hold attachments, so the journal stays and the original ones remain in the
/// Trash entry instead of being silently left there.
#[test]
fn recovery_keeps_staging_when_both_upload_folders_exist() {
    let mount = tempfile::tempdir().unwrap();
    let live = mount.path().join("rsvp.lunaform");
    std::fs::write(&live, b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let op = "expired-staged-form-upload-conflict";
    let user = "u1";
    let entry = "1-rsvp.lunaform";
    let planned = format!("{}/{}", files::TRASH_API_ALIAS, entry);
    let staged_answers = crate::api::forms::responses_db_for(mount.path(), &live).unwrap();
    std::fs::write(&staged_answers, b"original answers").unwrap();
    let trash = crate::drives::layout::Layout::detect(mount.path())
        .unwrap()
        .trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let landed = trash.join(entry);
    let moved_answers = crate::api::forms::responses_db_for(mount.path(), &landed).unwrap();
    std::fs::create_dir_all(moved_answers.parent().unwrap()).unwrap();
    std::fs::rename(&staged_answers, &moved_answers).unwrap();
    let live_uploads = crate::api::forms::files_dir_for(mount.path(), &live).unwrap();
    let staged_uploads = crate::api::forms::files_dir_for(mount.path(), &landed).unwrap();
    std::fs::create_dir_all(&live_uploads).unwrap();
    std::fs::create_dir_all(&staged_uploads).unwrap();
    std::fs::write(staged_uploads.join("old.txt"), b"original attachment").unwrap();
    std::fs::write(live_uploads.join("fresh.txt"), b"new attachment").unwrap();

    {
        let conn = state.db.lock().unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "rsvp.lunaform").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            user,
            "photos",
            "rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        files::note_trash_form_staging_state(
            &conn,
            op,
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            entry,
            Some(&landed),
            Some(&landed),
            &[landed.clone()],
        )
        .unwrap();
        conn.execute(
            "UPDATE delete_receipts SET created_at = ?1 WHERE op_id = ?2",
            rusqlite::params![crate::db::now_unix() - 25 * 3600, op],
        )
        .unwrap();
        assert!(
            files::reconcile_expired_form_staging(&conn, op, user).is_err(),
            "a conflict is not a completed recovery"
        );
        assert!(
            files::trash_form_staging(&conn, op).unwrap().is_some(),
            "the journal survives so a later sweep can finish"
        );
        assert!(
            files::form_delete_staging_pending(&conn, "photos", "rsvp.lunaform", None).unwrap()
        );
    }
    assert_eq!(
        std::fs::read(staged_uploads.join("old.txt")).unwrap(),
        b"original attachment"
    );
    assert!(live_uploads.join("fresh.txt").is_file());
    assert_eq!(std::fs::read(&moved_answers).unwrap(), b"original answers");
}

/// A sweep before the receipt expires cannot settle a staged form. The daemon
/// clock owns that recovery, so the sweep must not ask a client to poll for a
/// day, and the same sweep resolves the row once the window has passed.
#[test]
fn a_live_staged_form_receipt_waits_for_the_daemon_clock() {
    let mount = tempfile::tempdir().unwrap();
    let live = mount.path().join("rsvp.lunaform");
    std::fs::write(&live, b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let op = "live-staged-form";
    let user = "u1";
    let entry = "1-rsvp.lunaform";
    let planned = format!("{}/{}", files::TRASH_API_ALIAS, entry);
    let answers = crate::api::forms::responses_db_for(mount.path(), &live).unwrap();
    std::fs::write(&answers, b"original answers").unwrap();
    let trash = crate::drives::layout::Layout::detect(mount.path())
        .unwrap()
        .trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let landed = trash.join(entry);
    let moved = crate::api::forms::responses_db_for(mount.path(), &landed).unwrap();
    std::fs::create_dir_all(moved.parent().unwrap()).unwrap();
    std::fs::rename(&answers, &moved).unwrap();

    {
        let conn = state.db.lock().unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "rsvp.lunaform").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            user,
            "photos",
            "rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        files::note_trash_form_staging_state(
            &conn,
            op,
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            entry,
            Some(&landed),
            Some(&landed),
            &[landed.clone()],
        )
        .unwrap();
        let swept = files::reconcile_pending_photo_work(&conn).unwrap();
        assert_eq!(swept.settled, 0);
        assert!(
            !swept.retry_needed,
            "the receipt owns the move until it expires"
        );
        assert!(files::trash_form_staging(&conn, op).unwrap().is_some());

        conn.execute(
            "UPDATE delete_receipts SET created_at = ?1 WHERE op_id = ?2",
            rusqlite::params![crate::db::now_unix() - 25 * 3600, op],
        )
        .unwrap();
        let swept = files::reconcile_pending_photo_work(&conn).unwrap();
        assert_eq!(swept.settled, 1, "expiry makes the staged move recoverable");
        assert!(files::trash_form_staging(&conn, op).unwrap().is_none());
    }
    assert_eq!(std::fs::read(&answers).unwrap(), b"original answers");
    assert!(!moved.exists());
}

/// A staged form inside a folder blocks trashing the folder too: moving it
/// would strand the answers at the earlier Trash candidate.
#[test]
fn a_staged_form_blocks_trashing_its_parent_folder() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    files::note_trash_form_staging_state(
        &conn,
        "op",
        "photos",
        "forms/rsvp.lunaform",
        "forms/rsvp.lunaform",
        "1-rsvp.lunaform",
        None,
        None,
        &[],
    )
    .unwrap();
    assert!(files::form_delete_staging_pending(&conn, "photos", "forms", None).unwrap());
    assert!(
        files::form_delete_staging_pending(&conn, "photos", "forms/rsvp.lunaform", None).unwrap()
    );
    assert!(
        !files::form_delete_staging_pending(&conn, "photos", "forms/other.lunaform", None).unwrap()
    );
    assert!(!files::form_delete_staging_pending(&conn, "albums", "forms", None).unwrap());
}

/// A delete with its own operation id must not move a form whose answers are
/// still staged by an earlier delete. Those answers would be left at the
/// earlier trash candidate, so restoring the document could not bring them
/// back with it.
#[tokio::test]
async fn a_fresh_delete_refuses_a_staged_form_move() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), b"{}").unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = state.db.lock().unwrap();
        files::note_trash_form_staging_state(
            &conn,
            "op-staged",
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            "1-rsvp.lunaform",
            None,
            None,
            &[],
        )
        .unwrap();
    }
    for uri in [
        "/api/v1/drives/photos/files?path=rsvp.lunaform&op=op-fresh",
        "/api/v1/drives/photos/files?path=rsvp.lunaform",
    ] {
        let result = call(
            &app,
            json_req(Method::DELETE, uri, "", Some(&cookie), Some(&csrf)),
        )
        .await;
        assert_eq!(result.status(), StatusCode::CONFLICT);
        assert!(
            mount.path().join("rsvp.lunaform").exists(),
            "the document stayed put while its answers were staged"
        );
    }
}

/// A verified purge settles the receipt while its entry is still present to
/// match the snapshot. Without that, emptying Trash leaves a landed move that
/// every later probe reports as incomplete.
#[tokio::test]
async fn a_verified_purge_settles_the_landed_receipt() {
    let mount = tempfile::tempdir().unwrap();
    let photo = mount.path().join("photo.jpg");
    std::fs::write(&photo, vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    // Registration creates "max"; begin_delete_receipt needs that user's id.
    let (_cookie, _csrf) = admin_cookie(&app).await;
    let op = "op-purge-settles-receipt";
    files::set_test_trash_nonce(op, 1_710_000_700);
    let entry_name = format!("{}-photo.jpg", files::trash_entry_prefix(op));
    let entry = format!("{}/{}", files::TRASH_API_ALIAS, entry_name);
    let (user_id, snapshot) = {
        let conn = state.db.lock().unwrap();
        let proof = files::source_content_at(&photo).unwrap().unwrap();
        files::record_photo_cleanup_owner(&conn, "photos", op, "photo.jpg", Some(&proof)).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        (user.id, snapshot)
    };
    {
        let conn = state.db.lock().unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &user_id,
            "photos",
            "photo.jpg",
            Some(1200),
            &entry,
            &snapshot,
        )
        .unwrap();
        files::note_pending_photo_cleanup(&conn, op, &user_id, "photos", "photo.jpg").unwrap();
        files::note_pending_photo_cleanup_entry(&conn, op, &entry).unwrap();
    }
    let trash = crate::drives::layout::Layout::detect(mount.path())
        .unwrap()
        .trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    // A rename keeps the inode the snapshot recorded.
    std::fs::rename(&photo, trash.join(&entry_name)).unwrap();
    {
        let conn = state.db.lock().unwrap();
        files::note_landed_cleanups_for_purge(&conn, "photos", &entry, None).unwrap();
        let receipt = crate::db::get_delete_receipt(&conn, op).unwrap().unwrap();
        assert!(
            receipt.completed,
            "the receipt settled before the proof was destroyed"
        );
        assert!(
            files::pending_photo_cleanup(&conn, op)
                .unwrap()
                .unwrap()
                .move_landed
        );
    }
    files::clear_test_trash_nonce(op);
}

/// The normal rename marks its cleanup landed before the receipt settles, and
/// the photo sweep may clear that row in between. Purge must still find the
/// incomplete receipt and settle it while the entry is on disk.
#[tokio::test]
async fn a_purge_settles_an_incomplete_receipt_without_a_pending_row() {
    let mount = tempfile::tempdir().unwrap();
    let photo = mount.path().join("photo.jpg");
    std::fs::write(&photo, vec![b'a'; 1200]).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (_cookie, _csrf) = admin_cookie(&app).await;
    let op = "op-purge-no-pending-row";
    files::set_test_trash_nonce(op, 1_710_000_800);
    let entry_name = format!("{}-photo.jpg", files::trash_entry_prefix(op));
    let entry = format!("{}/{}", files::TRASH_API_ALIAS, entry_name);
    let (user_id, snapshot) = {
        let conn = state.db.lock().unwrap();
        let proof = files::source_content_at(&photo).unwrap().unwrap();
        files::record_photo_cleanup_owner(&conn, "photos", op, "photo.jpg", Some(&proof)).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
        let user = crate::db::get_user_by_username(&conn, "max")
            .unwrap()
            .unwrap();
        (user.id, snapshot)
    };
    {
        let conn = state.db.lock().unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &user_id,
            "photos",
            "photo.jpg",
            Some(1200),
            &entry,
            &snapshot,
        )
        .unwrap();
        files::note_pending_photo_cleanup(&conn, op, &user_id, "photos", "photo.jpg").unwrap();
        files::note_pending_photo_cleanup_entry(&conn, op, &entry).unwrap();
        files::note_pending_photo_cleanup_landed(&conn, op).unwrap();
        // What the deferred-work sweep leaves behind once it finishes the
        // photo cleanup before this receipt's own bookkeeping ran.
        files::clear_pending_photo_cleanup(&conn, op).unwrap();
    }
    let trash = crate::drives::layout::Layout::detect(mount.path())
        .unwrap()
        .trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    std::fs::rename(&photo, trash.join(&entry_name)).unwrap();
    {
        let conn = state.db.lock().unwrap();
        files::note_landed_cleanups_for_purge(&conn, "photos", &entry, None).unwrap();
        let receipt = crate::db::get_delete_receipt(&conn, op).unwrap().unwrap();
        assert!(
            receipt.completed,
            "the incomplete receipt was found without a pending cleanup row"
        );
    }
    files::clear_test_trash_nonce(op);
}

/// Cleanup intent lands before the rename; the entry it names is filled in at
/// the same moment as the receipt destination, not after the move returns.
#[test]
fn pending_cleanup_records_its_entry_before_replay() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    files::note_pending_photo_cleanup(&conn, "op", "u1", "photos", "photo.jpg").unwrap();
    assert!(
        files::pending_photo_cleanup(&conn, "op")
            .unwrap()
            .unwrap()
            .trash_path
            .is_empty()
    );
    files::note_pending_photo_cleanup_entry(&conn, "op", ".luna-trash/1-photo.jpg").unwrap();
    assert_eq!(
        files::pending_photo_cleanup(&conn, "op")
            .unwrap()
            .unwrap()
            .trash_path,
        ".luna-trash/1-photo.jpg"
    );
}

/// A second rename while the home is away must carry the deferred membership
/// to the final destination, keeping the original generation as the replay's
/// scope so a replacement at the old path is left alone.
#[test]
fn a_second_rename_carries_the_deferred_membership_forward() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    files::note_pending_album_ref_rename(
        &conn, "photos", "a.jpg", "b.jpg", "albums", "gen-b", "gen-a",
    )
    .unwrap();
    files::carry_pending_album_ref_renames_forward(
        &conn, "photos", "b.jpg", "c.jpg", "gen-c", "gen-b",
    )
    .unwrap();
    let pending = files::pending_album_ref_renames(&conn).unwrap();
    assert_eq!(pending.len(), 1, "the note moved forward, not duplicated");
    assert_eq!(pending[0].from_path, "a.jpg", "membership is still there");
    assert_eq!(
        pending[0].to_path, "c.jpg",
        "the vacant middle path is skipped"
    );
    assert_eq!(pending[0].generation, "gen-c");
    assert_eq!(pending[0].source_generation, "gen-a", "replay stays scoped");
}

/// A replacement renamed onto the old destination must not inherit the
/// deferred membership of the file that was there before. Matching only the
/// path would chain the wrong file's row forward.
#[test]
fn a_replacement_does_not_inherit_a_deferred_membership() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    files::note_pending_album_ref_rename(
        &conn, "photos", "a.jpg", "b.jpg", "albums", "gen-b", "gen-a",
    )
    .unwrap();
    files::carry_pending_album_ref_renames_forward(
        &conn,
        "photos",
        "b.jpg",
        "c.jpg",
        "gen-c",
        "some-other-generation",
    )
    .unwrap();
    let pending = files::pending_album_ref_renames(&conn).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].to_path, "b.jpg", "the original row is untouched");
    assert_eq!(pending[0].generation, "gen-b");
}

/// The host index is what delete snapshots read for album homes, so a verified
/// rename must advance that note as well as the source drive's copy.
#[test]
fn a_verified_rename_moves_the_host_home_note_too() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    files::note_album_ref_home(&conn, "photos", "a.jpg", "albums").unwrap();
    files::rename_album_ref_home(&conn, "photos", "a.jpg", "b.jpg", "albums").unwrap();
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM photo_album_ref_homes
             WHERE drive_id = 'photos' AND path = 'b.jpg' AND home_drive = 'albums'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 1, "the host note followed the rename");
}

/// A collision retry must not erase the companion sources on its way to the
/// next candidate. One write records the candidate, the source candidate and
/// both companions; advancing only the transfer note keeps their sources.
#[test]
fn staging_state_keeps_both_companion_sources_across_a_candidate_change() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    let uploads = std::path::Path::new("/drive/.luna-trash/old-rsvp.lunaform");
    let answers = std::path::Path::new("/drive/forms/rsvp.lunaform");
    files::note_trash_form_staging_state(
        &conn,
        "op",
        "photos",
        "forms/rsvp.lunaform",
        "old-rsvp.lunaform",
        "1-rsvp.lunaform",
        Some(uploads),
        Some(answers),
        &[],
    )
    .unwrap();
    // Record the next candidate while naming the same first source. The
    // companion paths written above must survive this transfer note.
    files::note_trash_form_staging_transfer(&conn, "op", "old-rsvp.lunaform", "2-rsvp.lunaform")
        .unwrap();
    let pair = files::trash_form_staging_pair(&conn, "op")
        .unwrap()
        .unwrap();
    let sidecars = files::trash_form_staging_sidecar_paths(&conn, "op")
        .unwrap()
        .unwrap();
    assert_eq!(pair.0, "old-rsvp.lunaform", "the first source survives");
    assert_eq!(pair.1, "2-rsvp.lunaform", "the candidate advanced");
    assert_eq!(sidecars.uploads_from.as_deref(), Some(uploads));
    assert_eq!(sidecars.answers_from.as_deref(), Some(answers));
}

/// Every endpoint that may hold part of an answers database goes into the
/// candidate write itself. A later candidate must not erase an earlier one,
/// and a crash before any separate note must not hide a split WAL from replay.
#[test]
fn staging_answer_sources_survive_a_candidate_change() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    let live = std::path::Path::new("/drive/forms/rsvp.lunaform");
    let first = std::path::Path::new("/drive/.luna-trash/1-rsvp.lunaform");
    let second = std::path::Path::new("/drive/.luna-trash/2-rsvp.lunaform");
    let sources = vec![
        live.to_path_buf(),
        first.to_path_buf(),
        second.to_path_buf(),
    ];
    files::note_trash_form_staging_state(
        &conn,
        "op",
        "photos",
        "forms/rsvp.lunaform",
        "1-rsvp.lunaform",
        "2-rsvp.lunaform",
        Some(first),
        Some(live),
        &sources,
    )
    .unwrap();
    assert_eq!(
        files::trash_form_staging_answer_sources(&conn, "op").unwrap(),
        sources,
        "the endpoints and the new candidate landed in one write"
    );
    assert_eq!(
        files::trash_form_staging(&conn, "op").unwrap().as_deref(),
        Some("2-rsvp.lunaform")
    );
}

/// A submission that got the form lock while its companions were staged can
/// leave a fresh answers database at the path the document just vacated. The
/// post-rename retirement must leave no live answers behind.
#[test]
fn a_submission_race_leaves_no_answers_at_the_vacated_form_path() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    // The marker laid down by adoption is what the sidecar paths and the
    // layout below resolve against.
    let (_dir, _app, _state) = test_app_with_state(mount.path());
    let answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"raced answers").unwrap();
    let uploads = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("upload.txt"), b"attachment").unwrap();
    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    std::fs::rename(&form, trash.join("1-rsvp.lunaform")).unwrap();

    files::retire_raced_form_sidecars(mount.path(), &form, "rsvp.lunaform");

    assert!(!answers.exists(), "the raced answers database was retired");
    assert!(!uploads.exists(), "the raced uploads folder was retired");
}

/// A cleanup that never landed stays pending and is reported as needing
/// another pass instead of being counted as settled.
#[test]
fn an_unlanded_pending_cleanup_is_not_counted_as_settled() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::note_pending_photo_cleanup(&conn, "op-unlanded", "u1", "photos", "photo.jpg").unwrap();
    files::note_pending_photo_cleanup_entry(&conn, "op-unlanded", ".luna-trash/1-photo.jpg")
        .unwrap();
    let swept = files::reconcile_pending_photo_cleanups(&conn).unwrap();
    assert_eq!(swept.settled, 0);
    assert!(swept.retry_needed, "the pending row still needs a pass");
    assert!(
        files::pending_photo_cleanup(&conn, "op-unlanded")
            .unwrap()
            .is_some()
    );
}

/// The landing is durable: emptying Trash later cannot turn a completed move
/// back into a doubtful one.
#[test]
fn a_landed_cleanup_keeps_its_proof_after_the_entry_is_gone() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    files::note_pending_photo_cleanup(&conn, "op-landed", "u1", "photos", "photo.jpg").unwrap();
    files::note_pending_photo_cleanup_entry(&conn, "op-landed", ".luna-trash/1-photo.jpg").unwrap();
    files::note_pending_photo_cleanup_landed(&conn, "op-landed").unwrap();
    let pending = files::pending_photo_cleanup(&conn, "op-landed")
        .unwrap()
        .unwrap();
    assert!(pending.move_landed);
}

/// A deferred rename whose home DB is briefly unreadable stays pending, and
/// the sweep says so rather than telling Photos it is done.
#[test]
fn a_failed_deferred_rename_is_reported_as_retry_needed() {
    let photos_mount = tempfile::tempdir().unwrap();
    let albums_mount = tempfile::tempdir().unwrap();
    let (dir, _app, state) = test_app_with_state(photos_mount.path());
    let prefix = luna_core::marker::pick_prefix(albums_mount.path()).unwrap();
    crate::drives::drive_db::create(
        albums_mount.path(),
        &luna_core::marker::Marker::new("albums", "Albums"),
        &prefix,
    )
    .unwrap();
    let db_file = crate::drives::drive_db::find_db_file(albums_mount.path()).unwrap();
    std::fs::write(&db_file, b"not a database").unwrap();
    {
        let conn = state.db.lock().unwrap();
        crate::db::upsert_drive(
            &conn,
            "albums",
            "Albums",
            "as_is",
            "ext4",
            "sdb",
            albums_mount.path().to_str().unwrap(),
        )
        .unwrap();
    }
    {
        let conn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
        files::note_pending_album_ref_rename(&conn, "photos", "a.jpg", "b.jpg", "albums", "", "")
            .unwrap();
    }
    let conn = state.db.lock().unwrap();
    let swept = files::reconcile_pending_photo_work(&conn).unwrap();
    assert_eq!(swept.settled, 0);
    assert!(swept.retry_needed, "the failed home must be swept again");
    drop(conn);
    drop(dir);
}

/// A photo deleted after a deferred rename still owns the membership left at
/// the old path, so the cleanup can retire it when the home returns.
#[test]
fn a_deferred_rename_is_included_in_the_delete_owner() {
    let photos_mount = tempfile::tempdir().unwrap();
    // The indexer sniffs magic bytes before it indexes anything; arbitrary
    // bytes would make it return None and leave this test with no photo.
    image::RgbaImage::from_pixel(64, 64, image::Rgba([200, 10, 10, 255]))
        .save(photos_mount.path().join("moved.jpg"))
        .unwrap();
    let albums_mount = tempfile::tempdir().unwrap();
    let (dir, _app, state) = test_app_with_state(photos_mount.path());
    let photo = crate::photos::index_one("photos", photos_mount.path(), "moved.jpg")
        .unwrap()
        .unwrap();
    let prefix = luna_core::marker::pick_prefix(albums_mount.path()).unwrap();
    crate::drives::drive_db::create(
        albums_mount.path(),
        &luna_core::marker::Marker::new("albums", "Albums"),
        &prefix,
    )
    .unwrap();
    {
        let conn = state.db.lock().unwrap();
        crate::db::upsert_drive(
            &conn,
            "albums",
            "Albums",
            "as_is",
            "ext4",
            "sdb",
            albums_mount.path().to_str().unwrap(),
        )
        .unwrap();
    }
    {
        let drive_conn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
        files::note_pending_album_ref_rename(
            &drive_conn,
            "photos",
            "old.jpg",
            "moved.jpg",
            "albums",
            &photo.generation,
            &photo.generation,
        )
        .unwrap();
    }
    {
        let conn = state.db.lock().unwrap();
        files::record_photo_cleanup_owner(&conn, "photos", "op-deferred-delete", "moved.jpg", None)
            .unwrap();
    }
    let drive_conn = crate::photos::open_drive_db(photos_mount.path()).unwrap();
    let payload: String = drive_conn
        .query_row(
            "SELECT album_items FROM photo_cleanup_owners WHERE op_id = 'op-deferred-delete'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(
        payload.contains("old.jpg"),
        "the deferred membership's old path is in the owner"
    );
    drop(dir);
}

/// A fill that began before an eviction must not repopulate the slot after a
/// replacement has filled it with its own bytes and generation.
#[test]
fn a_stale_thumb_fill_cannot_overwrite_a_replacement() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let revision = crate::photos::thumb_cache_revision("photos", "photo.jpg");
    crate::photos::thumb_replaced("photos", "photo.jpg");
    crate::api::photos::fill_thumb(
        &state,
        "photos",
        "photo.jpg",
        std::sync::Arc::from(&b"old bytes"[..]),
        1,
        "gen-old",
        revision,
    );
    assert!(
        state.ram_cache.get_thumb("photos", "photo.jpg").is_none(),
        "the stale fill was dropped"
    );
    crate::api::photos::fill_thumb(
        &state,
        "photos",
        "photo.jpg",
        std::sync::Arc::from(&b"new bytes"[..]),
        2,
        "gen-new",
        crate::photos::thumb_cache_revision("photos", "photo.jpg"),
    );
    assert_eq!(
        state
            .ram_cache
            .get_thumb("photos", "photo.jpg")
            .unwrap()
            .bytes
            .as_ref(),
        b"new bytes"
    );
}

/// A private form's disk leaf is opaque, but it is still a form. An expired
/// delete that never renamed the document must bring both companions back to
/// the live form; checking the disk leaf for `.lunaform` used to skip them and
/// then drop the only journal that named their Trash endpoints.
#[tokio::test]
async fn an_expired_private_form_delete_restores_its_sidecars() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("family")).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (_sam_cookie, _sam_csrf, sam_id) = admin_and_sam(&app).await;
    let _private = crate::private::create(mount.path(), "family/rsvp.lunaform", &sam_id).unwrap();
    let form = mount.path().join(crate::private::disk_rel(
        mount.path(),
        "family/rsvp.lunaform",
    ));
    std::fs::write(&form, b"{}").unwrap();
    let live_answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&live_answers, b"original answers").unwrap();
    let live_uploads = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    std::fs::create_dir_all(&live_uploads).unwrap();
    std::fs::write(live_uploads.join("upload.txt"), b"attachment").unwrap();

    let op = "op-expired-private-form";
    let entry = "1-rsvp.lunaform";
    let planned = format!("{}/{}", files::TRASH_API_ALIAS, entry);
    let snapshot = {
        let conn = state.db.lock().unwrap();
        files::trash_move_snapshot(&conn, "photos", "family/rsvp.lunaform").unwrap()
    };
    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let leaf = crate::private::disk_leaf(mount.path(), "family/rsvp.lunaform").unwrap();
    let landed = trash.join(&leaf);
    let staged_answers = crate::api::forms::responses_file_for(mount.path(), &landed).unwrap();
    let staged_uploads = crate::api::forms::files_dir_for(mount.path(), &landed).unwrap();
    // Crash after staging both companions, before the document moved.
    std::fs::rename(&live_answers, &staged_answers).unwrap();
    std::fs::rename(&live_uploads, &staged_uploads).unwrap();
    {
        let conn = state.db.lock().unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            &sam_id,
            "photos",
            "family/rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        files::note_pending_photo_cleanup(&conn, op, &sam_id, "photos", "family/rsvp.lunaform")
            .unwrap();
        files::note_pending_photo_cleanup_entry(&conn, op, &planned).unwrap();
        files::note_trash_form_staging_state(
            &conn,
            op,
            "photos",
            "family/rsvp.lunaform",
            "family/rsvp.lunaform",
            entry,
            Some(&landed),
            Some(&landed),
            &[landed.clone()],
        )
        .unwrap();
        conn.execute(
            "UPDATE delete_receipts SET created_at = ?1 WHERE op_id = ?2",
            rusqlite::params![crate::db::now_unix() - 25 * 3600, op],
        )
        .unwrap();
        assert!(files::reconcile_expired_form_staging(&conn, op, &sam_id).unwrap());
        assert!(
            files::trash_form_staging(&conn, op).unwrap().is_none(),
            "the journal clears only after both companions are back"
        );
        assert!(
            !files::form_delete_staging_pending(&conn, "photos", "family/rsvp.lunaform", None)
                .unwrap()
        );
    }
    assert_eq!(std::fs::read(&live_answers).unwrap(), b"original answers");
    assert!(live_uploads.join("upload.txt").exists());
    assert!(
        !staged_answers.exists(),
        "the staged answer copy moved back"
    );
    assert!(!staged_uploads.exists(), "the staged uploads moved back");
}

/// A PUT can rewrite a staged form in place, keeping its device and inode.
/// Recovery must not hand the answers staged for the old document to the new
/// one, and must keep the journal that names where those answers are.
#[test]
fn a_rewritten_form_does_not_inherit_staged_answers() {
    let mount = tempfile::tempdir().unwrap();
    let form = mount.path().join("rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let op = "op-rewritten-form";
    let user = "u1";
    let entry = "1-rsvp.lunaform";
    let planned = format!("{}/{}", files::TRASH_API_ALIAS, entry);
    let snapshot = {
        let conn = state.db.lock().unwrap();
        let proof = files::source_content_at(&form).unwrap().unwrap();
        files::trash_move_snapshot_with_content(&conn, "photos", "rsvp.lunaform", Some(&proof))
            .unwrap()
    };
    let live_answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&live_answers, b"original answers").unwrap();
    let trash = crate::drives::layout::Layout::detect(mount.path())
        .unwrap()
        .trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let landed = trash.join(entry);
    let staged_answers = crate::api::forms::responses_file_for(mount.path(), &landed).unwrap();
    std::fs::create_dir_all(staged_answers.parent().unwrap()).unwrap();
    std::fs::rename(&live_answers, &staged_answers).unwrap();
    // Same length, same inode, different bytes: only the recorded content
    // fingerprint can tell this is not the document whose delete was staged.
    std::fs::write(&form, b"[]").unwrap();
    {
        let conn = state.db.lock().unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            user,
            "photos",
            "rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        files::note_pending_photo_cleanup(&conn, op, user, "photos", "rsvp.lunaform").unwrap();
        files::note_pending_photo_cleanup_entry(&conn, op, &planned).unwrap();
        files::note_trash_form_staging_state(
            &conn,
            op,
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            entry,
            Some(&landed),
            Some(&landed),
            &[landed.clone()],
        )
        .unwrap();
        conn.execute(
            "UPDATE delete_receipts SET created_at = ?1 WHERE op_id = ?2",
            rusqlite::params![crate::db::now_unix() - 25 * 3600, op],
        )
        .unwrap();
        assert!(!files::reconcile_expired_form_staging(&conn, op, user).unwrap());
        assert!(files::trash_form_staging(&conn, op).unwrap().is_some());
    }
    assert!(
        staged_answers.exists(),
        "the old answers stay at their Trash entry"
    );
    assert!(!live_answers.exists());
    assert_eq!(std::fs::read(&form).unwrap(), b"[]");
}

/// A crash can move the uploads and only part of the SQLite family. A file
/// still at the live path is not a reason to abandon the other companions;
/// each file is reconciled on its own and the journal survives until all of
/// them are back.
#[test]
fn an_expired_staged_form_recovers_a_split_answers_family() {
    let mount = tempfile::tempdir().unwrap();
    let form = mount.path().join("rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let op = "op-expired-split-form";
    let user = "u1";
    let entry = "1-rsvp.lunaform";
    let planned = format!("{}/{}", files::TRASH_API_ALIAS, entry);
    let live_answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&live_answers, b"answers").unwrap();
    let mut live_journal = live_answers.clone().into_os_string();
    live_journal.push("-journal");
    let live_journal = std::path::PathBuf::from(live_journal);
    std::fs::write(&live_journal, b"journal").unwrap();
    let live_uploads = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    std::fs::create_dir_all(&live_uploads).unwrap();
    std::fs::write(live_uploads.join("upload.txt"), b"attachment").unwrap();
    let snapshot = {
        let conn = state.db.lock().unwrap();
        files::trash_move_snapshot(&conn, "photos", "rsvp.lunaform").unwrap()
    };
    let layout = crate::drives::layout::Layout::detect(mount.path()).unwrap();
    let trash = layout.trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let landed = trash.join(entry);
    let staged_answers = crate::api::forms::responses_file_for(mount.path(), &landed).unwrap();
    let staged_uploads = crate::api::forms::files_dir_for(mount.path(), &landed).unwrap();
    std::fs::rename(&live_answers, &staged_answers).unwrap();
    std::fs::rename(&live_uploads, &staged_uploads).unwrap();
    {
        let conn = state.db.lock().unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            user,
            "photos",
            "rsvp.lunaform",
            None,
            &planned,
            &snapshot,
        )
        .unwrap();
        files::note_pending_photo_cleanup(&conn, op, user, "photos", "rsvp.lunaform").unwrap();
        files::note_pending_photo_cleanup_entry(&conn, op, &planned).unwrap();
        files::note_trash_form_staging_state(
            &conn,
            op,
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            entry,
            Some(&landed),
            Some(&landed),
            &[landed.clone()],
        )
        .unwrap();
        conn.execute(
            "UPDATE delete_receipts SET created_at = ?1 WHERE op_id = ?2",
            rusqlite::params![crate::db::now_unix() - 25 * 3600, op],
        )
        .unwrap();
        assert!(files::reconcile_expired_form_staging(&conn, op, user).unwrap());
        assert!(files::trash_form_staging(&conn, op).unwrap().is_none());
    }
    assert_eq!(std::fs::read(&live_answers).unwrap(), b"answers");
    assert_eq!(std::fs::read(&live_journal).unwrap(), b"journal");
    assert!(live_uploads.join("upload.txt").exists());
    assert!(!staged_answers.exists());
    assert!(!staged_uploads.exists());
}

/// The cleanup row that discovers a staged form can settle while the receipt
/// is still inside its retry window. Sweeping the staging table on its own is
/// what keeps that move reachable after the cleanup row is gone.
#[test]
fn a_staged_form_is_swept_without_a_cleanup_row() {
    let mount = tempfile::tempdir().unwrap();
    let form = mount.path().join("rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let op = "op-staging-only-sweep";
    let user = "u1";
    let entry = "1-rsvp.lunaform";
    let planned = format!("{}/{}", files::TRASH_API_ALIAS, entry);
    let answers = crate::api::forms::responses_file_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"answers").unwrap();
    let snapshot = {
        let conn = state.db.lock().unwrap();
        files::trash_move_snapshot(&conn, "photos", "rsvp.lunaform").unwrap()
    };
    let conn = state.db.lock().unwrap();
    crate::db::begin_delete_receipt_with_snapshot(
        &conn,
        op,
        user,
        "photos",
        "rsvp.lunaform",
        None,
        &planned,
        &snapshot,
    )
    .unwrap();
    // No entry was written: the daemon stopped before `before_rename`.
    files::note_pending_photo_cleanup(&conn, op, user, "photos", "rsvp.lunaform").unwrap();
    files::note_trash_form_staging_state(
        &conn,
        op,
        "photos",
        "rsvp.lunaform",
        "rsvp.lunaform",
        entry,
        Some(&form),
        Some(&form),
        &[form.clone()],
    )
    .unwrap();
    let first = files::reconcile_pending_photo_cleanups(&conn).unwrap();
    assert_eq!(first.settled, 1, "the empty cleanup intent settled");
    assert!(files::pending_photo_cleanup(&conn, op).unwrap().is_none());
    assert!(
        files::trash_form_staging(&conn, op).unwrap().is_some(),
        "a live receipt still owns this staged move"
    );
    conn.execute(
        "UPDATE delete_receipts SET created_at = ?1 WHERE op_id = ?2",
        rusqlite::params![crate::db::now_unix() - 25 * 3600, op],
    )
    .unwrap();
    let second = files::reconcile_pending_photo_cleanups(&conn).unwrap();
    assert_eq!(second.settled, 1, "the staging row was swept on its own");
    assert!(files::trash_form_staging(&conn, op).unwrap().is_none());
    assert!(form.is_file(), "the document never left");
}

/// A staged form's answers sit at a Trash candidate named for its original
/// path. Renaming the form or its parent, or moving either, must not strand
/// them there the way a fresh delete already refuses to.
#[test]
fn a_staged_form_blocks_ordinary_renames_and_moves() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    std::fs::write(mount.path().join("forms/rsvp.lunaform"), b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::note_trash_form_staging_state(
        &conn,
        "op-stage-rename",
        "photos",
        "forms/rsvp.lunaform",
        "forms/rsvp.lunaform",
        "1-rsvp.lunaform",
        None,
        None,
        &[],
    )
    .unwrap();
    let busy = |e: FilesError| matches!(e, FilesError::Io(ref io) if io.kind() == std::io::ErrorKind::ResourceBusy);
    assert!(busy(
        files::rename(&conn, "photos", "forms/rsvp.lunaform", "other.lunaform").unwrap_err()
    ));
    assert!(busy(
        files::rename(&conn, "photos", "forms", "archive").unwrap_err()
    ));
    assert!(busy(
        files::move_rel(&conn, "photos", "forms/rsvp.lunaform", "other.lunaform").unwrap_err()
    ));
    assert!(busy(
        files::move_rel(&conn, "photos", "forms", "archive").unwrap_err()
    ));
    files::create(&conn, "photos", "note.txt").unwrap();
    files::rename(&conn, "photos", "note.txt", "moved.txt").unwrap();
}

/// Insert a path link and refuse every later link update, so a rename's
/// grant repath fails partway through (after the member rows moved).
fn insert_link_and_fail_its_repath(conn: &rusqlite::Connection, id: &str, path: &str) {
    let owner = crate::db::get_user_by_username(conn, "max")
        .unwrap()
        .unwrap();
    crate::db::insert_access_link(
        conn,
        &crate::db::AccessLinkRow {
            id: id.to_string(),
            token_hash: format!("hash-{id}"),
            token: String::new(),
            subject_kind: crate::access::KIND_PATH.to_string(),
            drive_id: "photos".to_string(),
            path: path.to_string(),
            album_id: String::new(),
            caps: crate::access::CAP_VIEW,
            password_hash: String::new(),
            expires_at: None,
            created_by: owner.id,
            created_at: 1,
        },
    )
    .unwrap();
    conn.execute(
        "CREATE TRIGGER fail_link_repath BEFORE UPDATE ON access_links \
         BEGIN SELECT RAISE(ABORT, 'forced link failure'); END",
        [],
    )
    .unwrap();
}

/// An ordinary rename of a form that was never responded to has no
/// companions of its own to move, but orphaned answers and uploads
/// standing at the new name must still refuse it: committing would
/// attach them to this form. The document stays put and the orphans are
/// left exactly as they stood.
#[test]
fn an_ordinary_rename_refuses_orphaned_form_companions() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    let dest_form = mount.path().join("forms/party.lunaform");
    let orphan_db = crate::api::forms::responses_db_for(mount.path(), &dest_form).unwrap();
    std::fs::write(&orphan_db, b"orphan answers").unwrap();
    let orphan_uploads = crate::api::forms::files_dir_for(mount.path(), &dest_form).unwrap();
    std::fs::create_dir_all(&orphan_uploads).unwrap();
    std::fs::write(orphan_uploads.join("orphan.txt"), b"orphan upload").unwrap();
    let src_db = crate::api::forms::responses_db_for(mount.path(), &form).unwrap();
    let src_uploads = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    assert!(
        !src_db.exists() && !src_uploads.exists(),
        "the source form was never responded to and has no uploads"
    );

    let refused = |conn: &rusqlite::Connection| {
        matches!(
            files::rename(conn, "photos", "forms/rsvp.lunaform", "party.lunaform"),
            Err(FilesError::Io(ref io)) if io.kind() == std::io::ErrorKind::AlreadyExists
        )
    };
    assert!(
        refused(&conn),
        "the occupied destination refuses the rename"
    );
    assert!(form.exists(), "the form stayed put");
    assert!(!dest_form.exists(), "no form landed beside the orphans");
    assert_eq!(std::fs::read(&orphan_db).unwrap(), b"orphan answers");
    assert_eq!(
        std::fs::read(orphan_uploads.join("orphan.txt")).unwrap(),
        b"orphan upload"
    );

    // With only the answers orphan left, the rename still refuses.
    std::fs::remove_dir_all(&orphan_uploads).unwrap();
    assert!(
        refused(&conn),
        "the orphaned answers alone refuse the rename"
    );
    assert!(form.exists(), "the form stayed put again");
    assert_eq!(std::fs::read(&orphan_db).unwrap(), b"orphan answers");

    // Both destination companion paths free: the rename lands and, the
    // source having none, no companions appear at the new name.
    std::fs::remove_file(&orphan_db).unwrap();
    files::rename(&conn, "photos", "forms/rsvp.lunaform", "party.lunaform").unwrap();
    assert!(
        dest_form.exists(),
        "the form renamed once the orphans were gone"
    );
    assert!(!form.exists());
    assert!(!src_db.exists() && !src_uploads.exists());
}

/// When the grant repath behind an ordinary rename fails, its savepoint
/// restores the old grant rows: the document and companions must go back
/// to the old path those rows still describe, not stay at the new name.
#[test]
fn a_rename_whose_grant_repath_fails_puts_the_form_and_companions_back() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_db_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"answers").unwrap();
    let uploads = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("note.txt"), b"upload").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    insert_link_and_fail_its_repath(&conn, "link-rename", "forms/rsvp.lunaform");

    let result = files::rename(&conn, "photos", "forms/rsvp.lunaform", "party.lunaform");
    assert!(
        matches!(result, Err(FilesError::Db(_))),
        "the refused grant repath fails the rename: {result:?}"
    );

    let dest_form = mount.path().join("forms/party.lunaform");
    assert!(form.exists(), "the document went back to the old name");
    assert!(!dest_form.exists(), "nothing stayed at the new name");
    assert_eq!(
        std::fs::read(&answers).unwrap(),
        b"answers",
        "the answers went back with the form"
    );
    assert_eq!(
        std::fs::read(uploads.join("note.txt")).unwrap(),
        b"upload",
        "the uploads went back with the form"
    );
    let dest_answers = crate::api::forms::responses_db_for(mount.path(), &dest_form).unwrap();
    let dest_uploads = crate::api::forms::files_dir_for(mount.path(), &dest_form).unwrap();
    assert!(!dest_answers.exists() && !dest_uploads.exists());
    let link = crate::db::get_access_link(&conn, "link-rename")
        .unwrap()
        .unwrap();
    assert_eq!(
        link.path, "forms/rsvp.lunaform",
        "the grant stayed at the old path"
    );
}

/// The same rollback covers a private item: its row was repathed to the
/// new name before the grant repath refused, so the row (and the form
/// inside the folder) must be back at the old name afterwards.
#[test]
fn a_rename_whose_grant_repath_fails_puts_a_private_folder_back() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::mkdir_as(&conn, "photos", "Mine", Some("alice")).unwrap();
    files::create(&conn, "photos", "Mine/rsvp.lunaform").unwrap();
    let form = mount
        .path()
        .join(crate::private::disk_rel(mount.path(), "Mine/rsvp.lunaform"));
    let answers = crate::api::forms::responses_db_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"answers").unwrap();
    let uploads = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("note.txt"), b"upload").unwrap();
    insert_link_and_fail_its_repath(&conn, "link-private-rename", "Mine");

    let result = files::rename(&conn, "photos", "Mine", "Mine2");
    assert!(
        matches!(result, Err(FilesError::Db(_))),
        "the refused grant repath fails the rename: {result:?}"
    );
    assert_eq!(
        crate::private::item_at(mount.path(), "Mine").map(|i| i.owner),
        Some("alice".to_string()),
        "the private row went back to the old name"
    );
    assert!(
        crate::private::item_at(mount.path(), "Mine2").is_none(),
        "no private row stayed at the new name"
    );
    assert!(form.exists(), "the form inside stayed under the old folder");
    assert_eq!(std::fs::read(&answers).unwrap(), b"answers");
    assert_eq!(std::fs::read(uploads.join("note.txt")).unwrap(), b"upload");
    let link = crate::db::get_access_link(&conn, "link-private-rename")
        .unwrap()
        .unwrap();
    assert_eq!(link.path, "Mine", "the grant stayed at the old path");
}

/// A shared folder can hold a private folder. Renaming the shared folder
/// repaths that descendant row to the new name, so when the grant repath
/// then refuses and the folder goes back, the descendant row must go back
/// with it even though the renamed folder itself is not private.
#[test]
fn a_rename_whose_grant_repath_fails_returns_a_private_descendant() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::mkdir(&conn, "photos", "Shared").unwrap();
    files::mkdir_as(&conn, "photos", "Shared/Mine", Some("alice")).unwrap();
    files::create(&conn, "photos", "Shared/Mine/note.txt").unwrap();
    assert_eq!(
        crate::private::item_at(mount.path(), "Shared/Mine").map(|i| i.owner),
        Some("alice".to_string()),
        "the private descendant starts under the shared folder"
    );
    insert_link_and_fail_its_repath(&conn, "link-shared-rename", "Shared");

    let result = files::rename(&conn, "photos", "Shared", "Shared2");
    assert!(
        matches!(result, Err(FilesError::Db(_))),
        "the refused grant repath fails the rename: {result:?}"
    );
    assert_eq!(
        crate::private::item_at(mount.path(), "Shared/Mine").map(|i| i.owner),
        Some("alice".to_string()),
        "the private descendant row went back under the old folder name"
    );
    assert!(
        crate::private::item_at(mount.path(), "Shared2/Mine").is_none(),
        "no private descendant row stayed at the new folder name"
    );
    assert!(mount.path().join("Shared").is_dir(), "the folder went back");
    assert!(
        !mount.path().join("Shared2").exists(),
        "nothing stayed at the new name"
    );
    let note_disk = mount.path().join(crate::private::disk_rel(
        mount.path(),
        "Shared/Mine/note.txt",
    ));
    assert!(
        note_disk.is_file(),
        "the file inside the private folder is back with it"
    );
    let link = crate::db::get_access_link(&conn, "link-shared-rename")
        .unwrap()
        .unwrap();
    assert_eq!(link.path, "Shared", "the grant stayed at the old path");
}

/// On a case-sensitive drive, `Survey.lunaform` and `survey.lunaform` are
/// different files with different answers databases. A capitals-only
/// rename must refuse when an answers database already stands at the new
/// spelling, and must carry its own answers to the new spelling when it
/// does not: folding the two spellings together would strand the source
/// answers and attach the destination orphan instead.
#[test]
fn a_capitals_only_form_rename_moves_answers_on_a_case_sensitive_drive() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/Survey.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    let src_db = crate::api::forms::responses_db_for(mount.path(), &form).unwrap();
    std::fs::write(&src_db, b"answers").unwrap();
    let src_uploads = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    std::fs::create_dir_all(&src_uploads).unwrap();
    std::fs::write(src_uploads.join("note.txt"), b"upload").unwrap();
    let dest_form = mount.path().join("forms/survey.lunaform");
    let dest_db = crate::api::forms::responses_db_for(mount.path(), &dest_form).unwrap();
    let dest_uploads = crate::api::forms::files_dir_for(mount.path(), &dest_form).unwrap();
    assert_ne!(src_db, dest_db);
    std::fs::write(&dest_db, b"orphan answers").unwrap();

    let result = files::rename(&conn, "photos", "forms/Survey.lunaform", "survey.lunaform");
    assert!(
        matches!(result, Err(FilesError::Io(ref io)) if io.kind() == std::io::ErrorKind::AlreadyExists),
        "the occupied destination refuses the rename: {result:?}"
    );
    assert!(form.exists(), "the form stayed at the old spelling");
    assert!(!dest_form.exists(), "no form landed beside the orphan");
    assert_eq!(std::fs::read(&src_db).unwrap(), b"answers");
    assert_eq!(std::fs::read(&dest_db).unwrap(), b"orphan answers");
    assert_eq!(
        std::fs::read(src_uploads.join("note.txt")).unwrap(),
        b"upload"
    );

    std::fs::remove_file(&dest_db).unwrap();
    files::rename(&conn, "photos", "forms/Survey.lunaform", "survey.lunaform").unwrap();
    assert!(dest_form.exists(), "the form renamed to the new spelling");
    assert!(!form.exists());
    assert_eq!(
        std::fs::read(&dest_db).unwrap(),
        b"answers",
        "the answers followed the capitals-only rename"
    );
    assert!(!src_db.exists(), "no answers stayed at the old spelling");
    assert_eq!(
        std::fs::read(dest_uploads.join("note.txt")).unwrap(),
        b"upload"
    );
    assert!(!src_uploads.exists());
}

/// A destination answers database that is a hard link to the source one
/// is a distinct directory entry under the destination name, not the
/// same entry under another spelling. Treating the shared inode as one
/// entry would skip the conflict check, rename the form, and leave the
/// source answers behind for a later form at the old name to inherit.
#[test]
fn a_hard_linked_destination_answers_database_refuses_the_rename() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    let src_db = crate::api::forms::responses_db_for(mount.path(), &form).unwrap();
    std::fs::write(&src_db, b"answers").unwrap();
    let dest_form = mount.path().join("forms/party.lunaform");
    let dest_db = crate::api::forms::responses_db_for(mount.path(), &dest_form).unwrap();
    std::fs::hard_link(&src_db, &dest_db).unwrap();
    let src_uploads = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    std::fs::create_dir_all(&src_uploads).unwrap();
    std::fs::write(src_uploads.join("note.txt"), b"upload").unwrap();
    let dest_uploads = crate::api::forms::files_dir_for(mount.path(), &dest_form).unwrap();

    let result = files::rename(&conn, "photos", "forms/rsvp.lunaform", "party.lunaform");
    assert!(
        matches!(result, Err(FilesError::Io(ref io)) if io.kind() == std::io::ErrorKind::AlreadyExists),
        "the hard-linked destination refuses the rename: {result:?}"
    );
    assert!(form.exists(), "the form stayed at the old name");
    assert!(!dest_form.exists(), "no form landed beside the hard link");
    assert_eq!(std::fs::read(&src_db).unwrap(), b"answers");
    assert_eq!(std::fs::read(&dest_db).unwrap(), b"answers");
    assert_eq!(
        std::fs::read(src_uploads.join("note.txt")).unwrap(),
        b"upload",
        "the uploads stayed with the source form"
    );
    assert!(!dest_uploads.exists());

    std::fs::remove_file(&dest_db).unwrap();
    files::rename(&conn, "photos", "forms/rsvp.lunaform", "party.lunaform").unwrap();
    assert!(
        dest_form.exists(),
        "the form renamed once the link was gone"
    );
    assert!(!form.exists());
    assert_eq!(std::fs::read(&dest_db).unwrap(), b"answers");
    assert!(!src_db.exists(), "no answers stayed at the old name");
    assert_eq!(
        std::fs::read(dest_uploads.join("note.txt")).unwrap(),
        b"upload"
    );
    assert!(!src_uploads.exists());
}

/// Renaming a private form itself moves only its private row on disk:
/// the form keeps its opaque disk name, so resolving its uploads folder
/// through that name after the row moved would name the new folder for
/// both ends and strand the old one.
#[test]
fn renaming_a_private_form_moves_its_uploads() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    crate::private::create(mount.path(), "forms/rsvp.lunaform", "alice").unwrap();
    let form = mount.path().join(crate::private::disk_rel(
        mount.path(),
        "forms/rsvp.lunaform",
    ));
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_db_for(mount.path(), &form).unwrap();
    std::fs::write(&answers, b"answers").unwrap();
    let uploads = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("note.txt"), b"upload").unwrap();

    files::rename(&conn, "photos", "forms/rsvp.lunaform", "party.lunaform").unwrap();

    assert_eq!(
        crate::private::item_at(mount.path(), "forms/party.lunaform").map(|i| i.owner),
        Some("alice".to_string()),
        "the private row moved to the new name"
    );
    assert!(
        crate::private::item_at(mount.path(), "forms/rsvp.lunaform").is_none(),
        "no private row stayed at the old name"
    );
    assert!(form.exists(), "the form kept its opaque disk name");
    assert_eq!(std::fs::read(&answers).unwrap(), b"answers");
    let dest_uploads = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    assert_eq!(
        std::fs::read(dest_uploads.join("note.txt")).unwrap(),
        b"upload",
        "the uploads followed the private form to its new name"
    );
    assert!(!uploads.exists(), "no uploads stayed under the old name");
}

/// Renaming a plain file to a `.lunaform` name turns it into a form, so
/// destination companions standing at the new name must refuse it just
/// as they refuse a form rename: committing would attach orphaned
/// answers and uploads to a file that was never a form and had no
/// companions of its own to move.
#[test]
fn renaming_a_non_form_to_a_form_name_refuses_orphaned_companions() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let src = mount.path().join("forms/note.txt");
    std::fs::write(&src, b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    let dest_form = mount.path().join("forms/party.lunaform");
    let orphan_db = crate::api::forms::responses_db_for(mount.path(), &dest_form).unwrap();
    std::fs::write(&orphan_db, b"orphan answers").unwrap();
    let orphan_uploads = crate::api::forms::files_dir_for(mount.path(), &dest_form).unwrap();
    std::fs::create_dir_all(&orphan_uploads).unwrap();
    std::fs::write(orphan_uploads.join("orphan.txt"), b"orphan upload").unwrap();

    let refused = |conn: &rusqlite::Connection| {
        matches!(
            files::rename(conn, "photos", "forms/note.txt", "party.lunaform"),
            Err(FilesError::Io(ref io)) if io.kind() == std::io::ErrorKind::AlreadyExists
        )
    };
    assert!(
        refused(&conn),
        "the occupied destination refuses the rename"
    );
    assert!(src.exists(), "the file stayed a plain file");
    assert!(!dest_form.exists(), "no form landed beside the orphans");
    assert_eq!(std::fs::read(&orphan_db).unwrap(), b"orphan answers");
    assert_eq!(
        std::fs::read(orphan_uploads.join("orphan.txt")).unwrap(),
        b"orphan upload"
    );

    std::fs::remove_dir_all(&orphan_uploads).unwrap();
    assert!(
        refused(&conn),
        "the orphaned answers alone refuse the rename"
    );
    assert!(src.exists(), "the file stayed put again");
    assert_eq!(std::fs::read(&orphan_db).unwrap(), b"orphan answers");

    std::fs::remove_file(&orphan_db).unwrap();
    files::rename(&conn, "photos", "forms/note.txt", "party.lunaform").unwrap();
    assert!(
        dest_form.exists(),
        "the file renamed once the orphans were gone"
    );
    assert!(!src.exists());
    assert!(!orphan_db.exists() && !orphan_uploads.exists());
}

/// On a mount that refuses `RENAME_NOREPLACE` the document rename lands
/// through the checked fallback, so the rollback must come back through
/// the same fallback: a companion refusal after the document moved must
/// not leave it at the new name just because the reverse rename alone
/// cannot use the unsupported syscall.
#[test]
fn a_failed_form_rename_returns_the_document_when_no_replace_is_unavailable() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    let dest_form = mount.path().join("forms/party.lunaform");
    let orphan_db = crate::api::forms::responses_db_for(mount.path(), &dest_form).unwrap();
    std::fs::write(&orphan_db, b"orphan answers").unwrap();
    let _unavailable = files::fail_test_rename_noreplace(&form);

    let result = files::rename(&conn, "photos", "forms/rsvp.lunaform", "party.lunaform");
    assert!(
        matches!(result, Err(FilesError::Io(ref io)) if io.kind() == std::io::ErrorKind::AlreadyExists),
        "the companion conflict refuses the rename: {result:?}"
    );
    assert!(form.exists(), "the document came back through the fallback");
    assert!(
        !dest_form.exists(),
        "the document did not stay at the new name"
    );
    assert_eq!(std::fs::read(&orphan_db).unwrap(), b"orphan answers");
}

/// The editor resolves the form through a canonical path. A query that spells
/// the same path with `./` must hit the staging guard as well, or the save
/// would install answers the replay then treats as a racing copy.
#[tokio::test]
async fn a_staged_form_refuses_an_editor_save_through_a_dot_path() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), b"{}").unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = state.db.lock().unwrap();
        files::note_trash_form_staging_state(
            &conn,
            "op-editor-dot-path",
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            "1-rsvp.lunaform",
            None,
            None,
            &[],
        )
        .unwrap();
    }
    let mut req = HttpReq::builder()
        .method(Method::PUT)
        .uri("/api/v1/forms/sqlite?drive_id=photos&path=./rsvp.lunaform&revision=0")
        .header("content-type", "application/octet-stream")
        .header("cookie", cookie)
        .header("x-csrf-token", csrf)
        .body(Body::from("a replacement answers database"))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(CLIENT));
    assert_eq!(call(&app, req).await.status(), StatusCode::CONFLICT);
}

/// A reset must refuse a form whose delete is staged. With the document still
/// live and its answers already in Trash, the reset used to report success at
/// revision 0 while expiry recovery could bring those answers back.
#[tokio::test]
async fn a_staged_form_refuses_an_answers_reset() {
    let mount = tempfile::tempdir().unwrap();
    let live = mount.path().join("rsvp.lunaform");
    std::fs::write(&live, b"{}").unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let live_answers = crate::api::forms::responses_db_for(mount.path(), &live).unwrap();
    std::fs::write(&live_answers, b"answers").unwrap();
    let trash = crate::drives::layout::Layout::detect(mount.path())
        .unwrap()
        .trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let landed = trash.join("1-rsvp.lunaform");
    let staged_answers = crate::api::forms::responses_db_for(mount.path(), &landed).unwrap();
    std::fs::create_dir_all(staged_answers.parent().unwrap()).unwrap();
    std::fs::rename(&live_answers, &staged_answers).unwrap();
    {
        let conn = state.db.lock().unwrap();
        files::note_trash_form_staging_state(
            &conn,
            "op-staged-clear",
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            "1-rsvp.lunaform",
            Some(&landed),
            Some(&landed),
            &[landed.clone()],
        )
        .unwrap();
    }
    let res = call(
        &app,
        json_req(
            Method::DELETE,
            "/api/v1/forms/responses?drive_id=photos&path=rsvp.lunaform&clear=1",
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
    assert!(
        staged_answers.is_file(),
        "the staged answers were not cleared"
    );
}

/// Empty Trash must not hash every file it is about to remove. Only an entry
/// whose verified, incomplete receipt needs a content proof may need bytes;
/// without that, an unreadable entry would block every other entry.
#[test]
fn a_purge_only_needs_proof_for_a_verified_incomplete_receipt() {
    let mount = tempfile::tempdir().unwrap();
    let photo = mount.path().join("photo.jpg");
    std::fs::write(&photo, vec![b'a'; 1200]).unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let op = "op-purge-proof-gate";
    files::set_test_trash_nonce(op, 1_710_000_900);
    let entry_name = format!("{}-photo.jpg", files::trash_entry_prefix(op));
    let entry = format!("{}/{}", files::TRASH_API_ALIAS, entry_name);
    {
        let conn = state.db.lock().unwrap();
        assert!(!files::purge_needs_content(&conn, "photos", &entry).unwrap());
    }
    let proof = files::source_content_at(&photo).unwrap().unwrap();
    {
        let conn = state.db.lock().unwrap();
        files::record_photo_cleanup_owner(&conn, "photos", op, "photo.jpg", Some(&proof)).unwrap();
        let snapshot = files::trash_move_snapshot(&conn, "photos", "photo.jpg").unwrap();
        crate::db::begin_delete_receipt_with_snapshot(
            &conn,
            op,
            "u1",
            "photos",
            "photo.jpg",
            Some(1200),
            &entry,
            &snapshot,
        )
        .unwrap();
        files::note_pending_photo_cleanup(&conn, op, "u1", "photos", "photo.jpg").unwrap();
        files::note_pending_photo_cleanup_entry(&conn, op, &entry).unwrap();
    }
    let trash = crate::drives::layout::Layout::detect(mount.path())
        .unwrap()
        .trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    std::fs::rename(&photo, trash.join(&entry_name)).unwrap();
    {
        let conn = state.db.lock().unwrap();
        assert!(files::purge_needs_content(&conn, "photos", &entry).unwrap());
    }
    files::clear_test_trash_nonce(op);
}

/// A queued move must not relocate a form (or the folder holding it) while an
/// earlier delete still has its answers staged at a Trash candidate. Expiry
/// recovery looks at the original path alone: moving the document first would
/// clear the journal there and strand the companions in Trash.
#[tokio::test]
async fn a_queued_move_refuses_a_staged_form() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    std::fs::write(mount.path().join("forms/rsvp.lunaform"), b"{}").unwrap();
    std::fs::create_dir_all(mount.path().join("archive")).unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = state.db.lock().unwrap();
        files::note_trash_form_staging_state(
            &conn,
            "op-staged-job",
            "photos",
            "forms/rsvp.lunaform",
            "forms/rsvp.lunaform",
            "1-rsvp.lunaform",
            None,
            None,
            &[],
        )
        .unwrap();
    }
    for from in ["forms/rsvp.lunaform", "forms"] {
        let res = call(
            &app,
            json_req(
                Method::POST,
                "/api/v1/jobs",
                &serde_json::json!({
                    "kind": "move",
                    "from_drive": "photos",
                    "from_path": from,
                    "to_drive": "photos",
                    "to_path": "archive",
                })
                .to_string(),
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        assert_eq!(res.status(), 200, "the move of {from} should be queued");
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let job: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let job_id = job["id"].as_str().unwrap();
        let mut final_state = String::new();
        for _ in 0..200 {
            let res = call(
                &app,
                json_req(
                    Method::GET,
                    &format!("/api/v1/jobs/{job_id}"),
                    "",
                    Some(&cookie),
                    Some(&csrf),
                ),
            )
            .await;
            let body = axum::body::to_bytes(res.into_body(), 1 << 20)
                .await
                .unwrap();
            let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
            final_state = v["state"].as_str().unwrap_or("").to_string();
            if final_state != "running" {
                assert_eq!(final_state, "error", "{}", v["error"]);
                assert_eq!(
                    v["error"].as_str().unwrap_or(""),
                    "This form is still being moved to the trash. Try again in a moment."
                );
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert_eq!(final_state, "error", "the move of {from} never settled");
        assert!(
            mount.path().join("forms/rsvp.lunaform").exists(),
            "the staged form stayed at its original path"
        );
        assert!(!mount.path().join("archive/rsvp.lunaform").exists());
    }
}

/// Deleting one response must refuse a form whose delete is staged. Member
/// and guest endpoints share this handler; without the guard it reports
/// success while the answer's attachment is still in Trash, and expiry
/// recovery can restore the orphan.
#[tokio::test]
async fn a_single_response_delete_refuses_a_staged_form() {
    let mount = tempfile::tempdir().unwrap();
    let live = mount.path().join("rsvp.lunaform");
    std::fs::write(&live, b"{}").unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    let answers = crate::api::forms::responses_db_for(mount.path(), &live).unwrap();
    {
        let mut store = crate::api::forms::store::FormStore::open(&answers).unwrap();
        store
            .insert("r1", "", crate::db::now_unix(), &serde_json::Map::new())
            .unwrap();
    }
    let trash = crate::drives::layout::Layout::detect(mount.path())
        .unwrap()
        .trash_dir(mount.path());
    std::fs::create_dir_all(&trash).unwrap();
    let landed = trash.join("1-rsvp.lunaform");
    let staged_answers = crate::api::forms::responses_db_for(mount.path(), &landed).unwrap();
    std::fs::create_dir_all(staged_answers.parent().unwrap()).unwrap();
    std::fs::rename(&answers, &staged_answers).unwrap();
    {
        let conn = state.db.lock().unwrap();
        files::note_trash_form_staging_state(
            &conn,
            "op-staged-single-delete",
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            "1-rsvp.lunaform",
            Some(&landed),
            Some(&landed),
            &[landed.clone()],
        )
        .unwrap();
    }
    let res = call(
        &app,
        json_req(
            Method::DELETE,
            "/api/v1/forms/responses?drive_id=photos&path=rsvp.lunaform&id=r1",
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
    assert!(
        staged_answers.is_file(),
        "the staged answers were left alone"
    );
    assert!(
        !answers.exists(),
        "the delete did not open a fresh answers database at the live path"
    );
    {
        let conn = state.db.lock().unwrap();
        assert!(
            files::form_delete_staging_pending(&conn, "photos", "rsvp.lunaform", None).unwrap(),
            "the staging journal still owns this form"
        );
    }
}

/// Shared-link and WebDAV deletes reach the same Trash helper as member
/// deletes. Without the guard there, either could move a form (or its parent)
/// while the answers stayed at an earlier Trash candidate. The operation that
/// owns the staging row must still be able to finish its own retry.
#[test]
fn the_shared_trash_helper_refuses_a_staged_form() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let (_dir, _app, state) = test_app_with_state(mount.path());
    let conn = state.db.lock().unwrap();
    files::note_trash_form_staging_state(
        &conn,
        "op-shared-helper",
        "photos",
        "forms/rsvp.lunaform",
        "forms/rsvp.lunaform",
        "1-rsvp.lunaform",
        None,
        None,
        &[],
    )
    .unwrap();
    for rel in ["forms/rsvp.lunaform", "forms"] {
        match files::delete_to_trash(&conn, "photos", rel) {
            Err(FilesError::Io(e)) => {
                assert_eq!(
                    e.kind(),
                    std::io::ErrorKind::ResourceBusy,
                    "delete of {rel} was not refused as busy"
                );
            }
            other => panic!("delete of {rel} should be refused: {other:?}"),
        }
    }
    assert!(form.exists(), "neither delete moved the staged form");

    // The receipt that owns the row may still move its own form.
    let landed = files::delete_to_trash_with_destination(
        &conn,
        "photos",
        "forms/rsvp.lunaform",
        Some("1"),
        true,
        Some("op-shared-helper"),
        |_| Ok(()),
    )
    .unwrap();
    assert_eq!(landed, ".luna-trash/1-rsvp.lunaform");
    assert!(!form.exists());
}

/// The form builder saves through the generic upload endpoint. Small files
/// buffer in RAM, where accepting the buffer commits the replacement: a staged
/// delete must refuse that commit so expiry recovery still finds its document.
#[tokio::test]
async fn a_staged_form_refuses_a_buffered_overwrite_save() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), b"original").unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = state.db.lock().unwrap();
        files::note_trash_form_staging_state(
            &conn,
            "op-buffered-save",
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            "1-rsvp.lunaform",
            None,
            None,
            &[],
        )
        .unwrap();
    }
    let boundary = "----luna";
    let body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"rsvp.lunaform\"\r\nContent-Type: text/plain\r\n\r\nreplacement\r\n--{boundary}--\r\n"
    );
    let mut http = HttpReq::builder()
        .method(Method::POST)
        .uri("/api/v1/drives/photos/files/upload?overwrite=1")
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .header("cookie", &cookie)
        .header("x-csrf-token", &csrf)
        .body(Body::from(body.clone()))
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, http).await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
    assert_eq!(
        std::fs::read(mount.path().join("rsvp.lunaform")).unwrap(),
        b"original",
        "the staged document was not replaced"
    );
    assert!(
        state
            .ram_cache
            .get_dirty("photos", "rsvp.lunaform")
            .is_none(),
        "no replacement buffer was accepted"
    );

    // Once the staging row is gone the same save succeeds.
    {
        let conn = state.db.lock().unwrap();
        files::clear_trash_form_staging(&conn, "op-buffered-save").unwrap();
    }
    let mut http = HttpReq::builder()
        .method(Method::POST)
        .uri("/api/v1/drives/photos/files/upload?overwrite=1")
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .header("cookie", &cookie)
        .header("x-csrf-token", &csrf)
        .body(Body::from(body))
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    assert_eq!(call(&app, http).await.status(), 200);
    let res = call(
        &app,
        json_req(
            Method::GET,
            "/api/v1/drives/photos/files/content?path=rsvp.lunaform",
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    assert_eq!(&body[..], b"replacement");
}

/// A form builder may also take the direct-to-disk upload path when the RAM
/// budget refuses the buffer. The staging check must guard that commit too.
#[tokio::test]
async fn a_staged_form_refuses_a_direct_overwrite_save() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), b"original").unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    {
        let conn = state.db.lock().unwrap();
        files::note_trash_form_staging_state(
            &conn,
            "op-direct-save",
            "photos",
            "rsvp.lunaform",
            "rsvp.lunaform",
            "1-rsvp.lunaform",
            None,
            None,
            &[],
        )
        .unwrap();
    }
    // Force the spill path without allocating a multi-megabyte request body.
    state.ram_cache.begin_close("photos");
    let boundary = "----luna";
    let body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"rsvp.lunaform\"\r\nContent-Type: text/plain\r\n\r\nreplacement\r\n--{boundary}--\r\n"
    );
    let mut http = HttpReq::builder()
        .method(Method::POST)
        .uri("/api/v1/drives/photos/files/upload?overwrite=1")
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .header("cookie", &cookie)
        .header("x-csrf-token", &csrf)
        .body(Body::from(body))
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, http).await;
    state.ram_cache.end_close("photos");
    assert_eq!(res.status(), StatusCode::CONFLICT);
    assert_eq!(
        std::fs::read(mount.path().join("rsvp.lunaform")).unwrap(),
        b"original",
        "the staged document was not replaced on disk"
    );
}

/// The guard lives at the shared disk commit, not just at the save's first
/// check. A form staged after that check still cannot be replaced, and a
/// plain create of another name stays unaffected.
#[test]
fn the_shared_disk_commit_refuses_a_staged_form() {
    let dir = tempfile::tempdir().unwrap();
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    let dest = dir.path().join("rsvp.lunaform");
    std::fs::write(&dest, b"original").unwrap();
    let temp = dir.path().join("pending");
    std::fs::write(&temp, b"replacement").unwrap();
    files::note_trash_form_staging_state(
        &conn,
        "op-shared-commit",
        "photos",
        "rsvp.lunaform",
        "rsvp.lunaform",
        "1-rsvp.lunaform",
        None,
        None,
        &[],
    )
    .unwrap();

    let err = files::install_temp_checked(&conn, "photos", "rsvp.lunaform", &temp, &dest, true)
        .unwrap_err();
    assert!(
        files::is_form_staging_busy(&err),
        "the commit reported the staged-form conflict"
    );
    assert_eq!(std::fs::read(&dest).unwrap(), b"original");
    // A create that replaces nothing has no journal to disturb.
    let other = dir.path().join("elsewhere.txt");
    files::install_temp_checked(&conn, "photos", "elsewhere.txt", &temp, &other, false).unwrap();
    assert_eq!(std::fs::read(&other).unwrap(), b"replacement");
}

/// Two adopted drives on different filesystems, so a move falls back to
/// copy-then-trash. Mirrors the setup used by the job tests.
fn cross_fs_test_app() -> Option<(
    tempfile::TempDir,
    tempfile::TempDir,
    axum::Router,
    crate::AppState,
)> {
    use std::os::unix::fs::MetadataExt;
    let shm = std::path::PathBuf::from("/dev/shm");
    if std::fs::metadata(&shm).ok()?.dev() == std::fs::metadata(std::env::temp_dir()).ok()?.dev() {
        return None;
    }
    let dir_a = tempfile::tempdir().ok()?;
    let dir_b = tempfile::TempDir::new_in(&shm).ok()?;
    let conn = crate::db::open(&dir_a.path().join("luna.db")).ok()?;
    let root_a = dir_a.path().join("a");
    std::fs::create_dir_all(&root_a).ok()?;
    let prefix_a = luna_core::marker::pick_prefix(&root_a).ok()?;
    crate::drives::drive_db::create(
        &root_a,
        &luna_core::marker::Marker::new("a", "A"),
        &prefix_a,
    )
    .ok()?;
    crate::db::upsert_drive(&conn, "a", "A", "as_is", "ext4", "sda", root_a.to_str()?).ok()?;
    let root_b = dir_b.path().join("b");
    std::fs::create_dir_all(&root_b).ok()?;
    let prefix_b = luna_core::marker::pick_prefix(&root_b).ok()?;
    crate::drives::drive_db::create(
        &root_b,
        &luna_core::marker::Marker::new("b", "B"),
        &prefix_b,
    )
    .ok()?;
    crate::db::upsert_drive(&conn, "b", "B", "as_is", "ext4", "sdb", root_b.to_str()?).ok()?;
    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir_a.path()));
    let state = crate::AppState::new(conn, drive_manager, dir_a.path());
    let app = api::router()
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::auth::guard,
        ))
        .with_state(state.clone());
    Some((dir_a, dir_b, app, state))
}

/// Two adopted drives on the SAME filesystem, so a cross-drive move
/// takes the rename-in-place path instead of copy-then-trash.
fn same_fs_cross_drive_test_app() -> (tempfile::TempDir, axum::Router, crate::AppState) {
    let dir = tempfile::tempdir().unwrap();
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    for (drive_id, label, device) in [("a", "A", "sda"), ("b", "B", "sdb")] {
        let root = dir.path().join(drive_id);
        std::fs::create_dir_all(&root).unwrap();
        let prefix = luna_core::marker::pick_prefix(&root).unwrap();
        crate::drives::drive_db::create(
            &root,
            &luna_core::marker::Marker::new(drive_id, label),
            &prefix,
        )
        .unwrap();
        crate::db::upsert_drive(
            &conn,
            drive_id,
            label,
            "as_is",
            "ext4",
            device,
            root.to_str().unwrap(),
        )
        .unwrap();
    }
    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = crate::AppState::new(conn, drive_manager, dir.path());
    let app = api::router()
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::auth::guard,
        ))
        .with_state(state.clone());
    (dir, app, state)
}

/// A cross-drive move of a form with no companions of its own stages
/// none, so publication must check every destination companion path:
/// orphaned answers and uploads at the destination refuse the move
/// before the document lands, the orphans survive, and the source is
/// never trashed for a copy that did not happen.
#[tokio::test]
async fn a_cross_drive_move_without_companions_refuses_orphaned_destination_companions() {
    let Some((dir_a, dir_b, app, _state)) = cross_fs_test_app() else {
        eprintln!("skip: no distinct /dev/shm filesystem for EXDEV test");
        return;
    };
    let root_a = dir_a.path().join("a");
    let root_b = dir_b.path().join("b");
    let form = root_a.join("rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let src_answers = crate::api::forms::responses_db_for(&root_a, &form).unwrap();
    let src_uploads = crate::api::forms::files_dir_for(&root_a, &form).unwrap();
    assert!(
        !src_answers.exists() && !src_uploads.exists(),
        "the source form has no companions to stage"
    );
    let dest = root_b.join("rsvp.lunaform");
    let orphan_answers = crate::api::forms::responses_db_for(&root_b, &dest).unwrap();
    std::fs::write(&orphan_answers, b"orphan answers").unwrap();
    let orphan_uploads = crate::api::forms::files_dir_for(&root_b, &dest).unwrap();
    std::fs::create_dir_all(&orphan_uploads).unwrap();
    std::fs::write(orphan_uploads.join("orphan.txt"), b"orphan upload").unwrap();
    let (cookie, csrf) = admin_cookie(&app).await;

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "a",
                "from_path": "rsvp.lunaform",
                "to_drive": "b",
                "to_path": "",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    let mut final_state = String::new();
    for _ in 0..200 {
        let res = call(
            &app,
            json_req(
                Method::GET,
                &format!("/api/v1/jobs/{id}"),
                "",
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        final_state = v["state"].as_str().unwrap_or("").to_string();
        if final_state != "running" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(
        final_state, "error",
        "the occupied destination refuses the move"
    );
    assert!(form.exists(), "the source form was never trashed");
    assert!(!src_answers.exists() && !src_uploads.exists());
    assert!(!dest.exists(), "no form landed beside the orphans");
    assert_eq!(
        std::fs::read(&orphan_answers).unwrap(),
        b"orphan answers",
        "the orphan answers were not deleted by the refresh"
    );
    assert_eq!(
        std::fs::read(orphan_uploads.join("orphan.txt")).unwrap(),
        b"orphan upload",
        "the orphan uploads were not deleted by the refresh"
    );
}

/// A cross-drive move of a form submitted through its VFAT short name
/// must trash the source under its stored name: the copy and the
/// companion refresh already use the stored form path, so passing the
/// submitted short spelling to Trash would skip the companion repath
/// (the short leaf lacks the form suffix) and strand the source
/// answers and uploads at the old live name, where a replacement form
/// could pick them up. The hard link stands in for the short name on
/// this host, as in the rename test above; the short entry it leaves
/// behind is that stand-in only.
#[tokio::test]
async fn a_cross_drive_move_through_a_short_name_trashes_the_source_form_companions() {
    let Some((dir_a, dir_b, app, _state)) = cross_fs_test_app() else {
        eprintln!("skip: no distinct /dev/shm filesystem for EXDEV test");
        return;
    };
    let root_a = dir_a.path().join("a");
    let root_b = dir_b.path().join("b");
    std::fs::create_dir_all(root_a.join("forms")).unwrap();
    std::fs::create_dir_all(root_b.join("inbox")).unwrap();
    let form = root_a.join("forms/surveyform.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    std::fs::hard_link(&form, root_a.join("forms/SURVEY~1.LUN")).unwrap();
    crate::files::fsrules::force_rules_for_tests(
        &root_a,
        crate::files::fsrules::FsRules::for_fs("vfat"),
    );
    let answers = crate::api::forms::responses_db_for(&root_a, &form).unwrap();
    {
        let mut store = crate::api::forms::store::FormStore::open(&answers).unwrap();
        store
            .insert("r1", "", crate::db::now_unix(), &serde_json::Map::new())
            .unwrap();
    }
    let uploads = crate::api::forms::files_dir_for(&root_a, &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("note.txt"), b"upload").unwrap();
    let (cookie, csrf) = admin_cookie(&app).await;

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "a",
                "from_path": "forms/SURVEY~1.LUN",
                "to_drive": "b",
                "to_path": "inbox",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    let mut final_state = String::new();
    let mut final_error = String::new();
    for _ in 0..200 {
        let res = call(
            &app,
            json_req(
                Method::GET,
                &format!("/api/v1/jobs/{id}"),
                "",
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        final_state = v["state"].as_str().unwrap_or("").to_string();
        final_error = v["error"].as_str().unwrap_or("").to_string();
        if final_state != "running" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(final_state, "done", "{final_error}");
    let dest_form = root_b.join("inbox/surveyform.lunaform");
    assert!(dest_form.exists(), "the form moved through the short name");
    let dest_answers = crate::api::forms::responses_db_for(&root_b, &dest_form).unwrap();
    assert!(
        dest_answers.is_file(),
        "the answers followed the move through the short name"
    );
    let dest_uploads = crate::api::forms::files_dir_for(&root_b, &dest_form).unwrap();
    assert_eq!(
        std::fs::read(dest_uploads.join("note.txt")).unwrap(),
        b"upload",
        "the uploads followed the move through the short name"
    );
    assert!(!answers.exists(), "no answers stayed at the old live name");
    assert!(!uploads.exists(), "no uploads stayed at the old live name");
    assert!(!form.exists(), "the stored source entry was trashed");
}

/// A queued move whose destination drive remounts while it waits for
/// the drive lock, leaving the requested folder missing at the new
/// mount, aborts instead of publishing at the old mount and trashing
/// the source at its current path.
#[tokio::test]
async fn a_queued_move_aborts_when_its_destination_folder_vanishes_at_the_new_mount() {
    let old_mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(old_mount.path().join("inbox")).unwrap();
    std::fs::write(old_mount.path().join("note.txt"), b"old mount").unwrap();
    let new_mount = tempfile::tempdir().unwrap();
    std::fs::write(new_mount.path().join("note.txt"), b"new mount").unwrap();
    {
        let prefix = luna_core::marker::pick_prefix(new_mount.path()).unwrap();
        crate::drives::drive_db::create(
            new_mount.path(),
            &luna_core::marker::Marker::new("photos", "Photos"),
            &prefix,
        )
        .unwrap();
    }
    let (_dir, app, state) = test_app_with_state(old_mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    // Hold the drive lock so the job waits before it resolves its paths.
    let drive_guard = state.db.drive_lock("photos").lock_owned().await;
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "photos",
                "from_path": "note.txt",
                "to_drive": "photos",
                "to_path": "inbox",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    {
        let conn = state.db.lock().unwrap();
        conn.execute(
            "UPDATE drives SET mount_point = ?1 WHERE id = 'photos'",
            [new_mount.path().to_str().unwrap()],
        )
        .unwrap();
    }
    drop(drive_guard);

    let mut final_state = String::new();
    for _ in 0..200 {
        let res = call(
            &app,
            json_req(
                Method::GET,
                &format!("/api/v1/jobs/{id}"),
                "",
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        final_state = v["state"].as_str().unwrap_or("").to_string();
        if final_state != "running" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(
        final_state, "error",
        "the move aborts when its destination folder is missing at the new mount"
    );
    assert_eq!(
        std::fs::read(new_mount.path().join("note.txt")).unwrap(),
        b"new mount",
        "the source at the current mount was never trashed"
    );
    assert_eq!(
        std::fs::read(old_mount.path().join("note.txt")).unwrap(),
        b"old mount",
        "the old mount's file was never touched"
    );
    assert!(
        !old_mount.path().join("inbox/note.txt").exists(),
        "nothing was published at the old mount"
    );
    assert!(
        !new_mount.path().join("inbox").exists(),
        "no destination folder was invented at the new mount"
    );
}

/// Refusing a cross-drive move at commit must not leave the copied answers and
/// attachments beside the removed destination document: a form created there
/// later would inherit them.
#[tokio::test]
async fn a_refused_cross_drive_move_removes_copied_form_companions() {
    let Some((dir_a, dir_b, app, state)) = cross_fs_test_app() else {
        eprintln!("skip: no distinct /dev/shm filesystem for EXDEV test");
        return;
    };
    let root_a = dir_a.path().join("a");
    let root_b = dir_b.path().join("b");
    let form = root_a.join("rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_db_for(&root_a, &form).unwrap();
    {
        let mut store = crate::api::forms::store::FormStore::open(&answers).unwrap();
        store
            .insert("r1", "", crate::db::now_unix(), &serde_json::Map::new())
            .unwrap();
    }
    let uploads = crate::api::forms::files_dir_for(&root_a, &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("upload.txt"), b"attachment").unwrap();
    let (cookie, csrf) = admin_cookie(&app).await;
    // Hold the source form's publication lock. The cross-device copy runs
    // and publishes the destination, then the commit waits here before
    // trashing the source. Staging is seeded only after the companions
    // landed on the destination, so the refusal has to come from the
    // commit check and clean up that copied form.
    let commit_guard = crate::api::forms::form_publication_lock(&form)
        .lock_owned()
        .await;
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "a",
                "from_path": "rsvp.lunaform",
                "to_drive": "b",
                "to_path": "",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let dest = root_b.join("rsvp.lunaform");
    let dest_answers = crate::api::forms::responses_db_for(&root_b, &dest).unwrap();
    let dest_uploads = crate::api::forms::files_dir_for(&root_b, &dest).unwrap();
    for _ in 0..200 {
        if dest_answers.is_file() && dest_uploads.join("upload.txt").is_file() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        dest_answers.is_file() && dest_uploads.join("upload.txt").is_file(),
        "the form and its companions were copied before the source commit"
    );
    {
        let conn = state.db.lock().unwrap();
        files::note_trash_form_staging_state(
            &conn,
            "op-staged-cross",
            "a",
            "rsvp.lunaform",
            "rsvp.lunaform",
            "1-rsvp.lunaform",
            None,
            None,
            &[],
        )
        .unwrap();
    }
    drop(commit_guard);
    let mut final_state = String::new();
    for _ in 0..200 {
        let res = call(
            &app,
            json_req(
                Method::GET,
                &format!("/api/v1/jobs/{id}"),
                "",
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        final_state = v["state"].as_str().unwrap_or("").to_string();
        if final_state != "running" {
            assert_eq!(final_state, "error", "{}", v["error"]);
            assert!(
                v["error"]
                    .as_str()
                    .unwrap_or("")
                    .contains("This form is still being moved to the trash"),
                "unexpected job error: {}",
                v["error"]
            );
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(final_state, "error", "the move never settled");
    assert!(form.exists(), "the staged source stayed put");

    assert!(!dest.exists(), "the partial document was removed");
    assert!(
        !dest_answers.exists(),
        "the copied answers database was left behind"
    );
    assert!(
        !dest_uploads.exists(),
        "the copied uploads folder was left behind"
    );
}

/// A cleanup target that survives rollback must be reported: a sidecar here
/// is a directory, so `remove_file` cannot take it out and the terminal text
/// must not claim "Nothing was moved."
#[tokio::test]
async fn a_surviving_form_sidecar_keeps_a_cross_drive_move_from_claiming_success() {
    let Some((dir_a, dir_b, app, state)) = cross_fs_test_app() else {
        eprintln!("skip: no distinct /dev/shm filesystem for EXDEV test");
        return;
    };
    let root_a = dir_a.path().join("a");
    let root_b = dir_b.path().join("b");
    let form = root_a.join("rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_db_for(&root_a, &form).unwrap();
    {
        let mut store = crate::api::forms::store::FormStore::open(&answers).unwrap();
        store
            .insert("r1", "", crate::db::now_unix(), &serde_json::Map::new())
            .unwrap();
    }
    let uploads = crate::api::forms::files_dir_for(&root_a, &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("upload.txt"), b"attachment").unwrap();
    let (cookie, csrf) = admin_cookie(&app).await;
    let commit_guard = crate::api::forms::form_publication_lock(&form)
        .lock_owned()
        .await;
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "a",
                "from_path": "rsvp.lunaform",
                "to_drive": "b",
                "to_path": "",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let dest = root_b.join("rsvp.lunaform");
    let dest_answers = crate::api::forms::responses_db_for(&root_b, &dest).unwrap();
    let dest_uploads = crate::api::forms::files_dir_for(&root_b, &dest).unwrap();
    for _ in 0..200 {
        if dest_answers.is_file() && dest_uploads.join("upload.txt").is_file() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        dest_answers.is_file() && dest_uploads.join("upload.txt").is_file(),
        "the form and its companions were copied before the source commit"
    );
    {
        let conn = state.db.lock().unwrap();
        files::note_trash_form_staging_state(
            &conn,
            "op-staged-cross-sidecar",
            "a",
            "rsvp.lunaform",
            "rsvp.lunaform",
            "1-rsvp.lunaform",
            None,
            None,
            &[],
        )
        .unwrap();
    }
    // Appears after the copy: rollback's remove_file cannot remove a
    // directory, so this companion survives even as root.
    let mut backup = dest_answers.as_os_str().to_os_string();
    backup.push(".bak");
    std::fs::create_dir(std::path::PathBuf::from(backup)).unwrap();
    drop(commit_guard);

    let mut final_error = String::new();
    let mut final_state = String::new();
    for _ in 0..200 {
        let res = call(
            &app,
            json_req(
                Method::GET,
                &format!("/api/v1/jobs/{id}"),
                "",
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        final_state = v["state"].as_str().unwrap_or("").to_string();
        if final_state != "running" {
            final_error = v["error"].as_str().unwrap_or("").to_string();
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(final_state, "error", "the move never settled");
    assert!(
        final_error.contains("still on the other drive"),
        "a surviving sidecar must be reported: {final_error}"
    );
    assert!(form.exists(), "the staged source stayed put");
}

/// A refused cross-drive move whose copied form companions were replaced
/// at the destination before rollback must not delete the replacements:
/// they are a later writer's answers and uploads, not this job's copies,
/// even though removing the destination document freed the name they
/// were created under.
#[tokio::test]
async fn a_refused_cross_drive_move_keeps_replaced_form_companions() {
    let Some((dir_a, dir_b, app, state)) = cross_fs_test_app() else {
        eprintln!("skip: no distinct /dev/shm filesystem for EXDEV test");
        return;
    };
    let root_a = dir_a.path().join("a");
    let root_b = dir_b.path().join("b");
    let form = root_a.join("rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_db_for(&root_a, &form).unwrap();
    {
        let mut store = crate::api::forms::store::FormStore::open(&answers).unwrap();
        store
            .insert("r1", "", crate::db::now_unix(), &serde_json::Map::new())
            .unwrap();
    }
    let uploads = crate::api::forms::files_dir_for(&root_a, &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("upload.txt"), b"attachment").unwrap();
    let (cookie, csrf) = admin_cookie(&app).await;
    let commit_guard = crate::api::forms::form_publication_lock(&form)
        .lock_owned()
        .await;
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "a",
                "from_path": "rsvp.lunaform",
                "to_drive": "b",
                "to_path": "",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let dest = root_b.join("rsvp.lunaform");
    let dest_answers = crate::api::forms::responses_db_for(&root_b, &dest).unwrap();
    let dest_uploads = crate::api::forms::files_dir_for(&root_b, &dest).unwrap();
    for _ in 0..200 {
        if dest_answers.is_file() && dest_uploads.join("upload.txt").is_file() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        dest_answers.is_file() && dest_uploads.join("upload.txt").is_file(),
        "the form and its companions were copied before the source commit"
    );
    {
        let conn = state.db.lock().unwrap();
        files::note_trash_form_staging_state(
            &conn,
            "op-replaced-cross",
            "a",
            "rsvp.lunaform",
            "rsvp.lunaform",
            "1-rsvp.lunaform",
            None,
            None,
            &[],
        )
        .unwrap();
    }
    // A later writer's companions, built beside the job's copies first
    // (so their entries cannot be reused identities) and swapped in
    // while the job is still waiting to commit on the source form lock.
    let new_answers = root_b.join("replacement.sqlite");
    std::fs::write(&new_answers, b"new writer answers").unwrap();
    std::fs::rename(&new_answers, &dest_answers).unwrap();
    let new_uploads = root_b.join("replacement-uploads");
    std::fs::create_dir(&new_uploads).unwrap();
    std::fs::write(new_uploads.join("new.txt"), b"new writer upload").unwrap();
    std::fs::remove_dir_all(&dest_uploads).unwrap();
    std::fs::rename(&new_uploads, &dest_uploads).unwrap();
    drop(commit_guard);

    let mut final_error = String::new();
    let mut final_state = String::new();
    for _ in 0..200 {
        let res = call(
            &app,
            json_req(
                Method::GET,
                &format!("/api/v1/jobs/{id}"),
                "",
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        final_state = v["state"].as_str().unwrap_or("").to_string();
        if final_state != "running" {
            final_error = v["error"].as_str().unwrap_or("").to_string();
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(final_state, "error", "the move never settled");
    assert!(
        final_error.contains("Nothing was moved."),
        "foreign companions left behind are not this job's copy: {final_error}"
    );
    assert!(form.exists(), "the staged source stayed put");
    assert!(!dest.exists(), "the partial document was removed");
    assert_eq!(
        std::fs::read(&dest_answers).unwrap(),
        b"new writer answers",
        "the new writer's answers survive rollback"
    );
    assert_eq!(
        std::fs::read(dest_uploads.join("new.txt")).unwrap(),
        b"new writer upload",
        "the new writer's uploads survive rollback"
    );
}

/// A refused cross-drive move's rollback removes the destination under
/// the destination drive's mutation lock, held continuously by the job
/// itself from publication through the refused source commit: while
/// the job waits for the source form lock, no destination writer can take
/// that lock (or interleave with the cleanup between the document
/// removal and the companion removal), and the copied document and
/// its companions stay put until the rollback the job runs itself.
#[tokio::test]
async fn a_refused_cross_drive_move_holds_the_destination_drive_lock_through_rollback() {
    let Some((dir_a, dir_b, app, state)) = cross_fs_test_app() else {
        eprintln!("skip: no distinct /dev/shm filesystem for EXDEV test");
        return;
    };
    let root_a = dir_a.path().join("a");
    let root_b = dir_b.path().join("b");
    let form = root_a.join("rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_db_for(&root_a, &form).unwrap();
    {
        let mut store = crate::api::forms::store::FormStore::open(&answers).unwrap();
        store
            .insert("r1", "", crate::db::now_unix(), &serde_json::Map::new())
            .unwrap();
    }
    let uploads = crate::api::forms::files_dir_for(&root_a, &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("upload.txt"), b"attachment").unwrap();
    let (cookie, csrf) = admin_cookie(&app).await;
    let commit_guard = crate::api::forms::form_publication_lock(&form)
        .lock_owned()
        .await;
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "a",
                "from_path": "rsvp.lunaform",
                "to_drive": "b",
                "to_path": "",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let dest = root_b.join("rsvp.lunaform");
    let dest_answers = crate::api::forms::responses_db_for(&root_b, &dest).unwrap();
    let dest_uploads = crate::api::forms::files_dir_for(&root_b, &dest).unwrap();
    for _ in 0..200 {
        if dest_answers.is_file() && dest_uploads.join("upload.txt").is_file() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        dest_answers.is_file() && dest_uploads.join("upload.txt").is_file(),
        "the form and its companions were copied before the source commit"
    );
    {
        let conn = state.db.lock().unwrap();
        files::note_trash_form_staging_state(
            &conn,
            "op-locked-cross",
            "a",
            "rsvp.lunaform",
            "rsvp.lunaform",
            "1-rsvp.lunaform",
            None,
            None,
            &[],
        )
        .unwrap();
    }
    for _ in 0..25 {
        assert!(
            state.db.drive_lock("b").try_lock_owned().is_err(),
            "the job holds the destination drive lock from publication \
             through the source commit attempt and the rollback"
        );
        assert!(
            dest.exists() && dest_answers.is_file() && dest_uploads.is_dir(),
            "the published copy stays put while the job holds the lock"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    drop(commit_guard);

    let mut final_state = String::new();
    for _ in 0..200 {
        let res = call(
            &app,
            json_req(
                Method::GET,
                &format!("/api/v1/jobs/{id}"),
                "",
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        final_state = v["state"].as_str().unwrap_or("").to_string();
        if final_state != "running" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(final_state, "error", "the move never settled");
    assert!(form.exists(), "the staged source stayed put");
    assert!(
        !dest.exists(),
        "the partial document was removed after the lock"
    );
    assert!(
        !dest_answers.exists(),
        "the copied answers database was removed after the lock"
    );
    assert!(
        !dest_uploads.exists(),
        "the copied uploads folder was removed after the lock"
    );
}

/// A cross-drive folder move takes both drive locks in sorted order
/// before publishing, so while it waits for the source drive it holds
/// nothing and nothing is published yet: cancelling there discards
/// only the job's private staging tree, and no writer ever saw a
/// half-committed folder.
#[tokio::test]
async fn a_cancelled_cross_drive_folder_move_holds_the_destination_lock_until_rollback() {
    let Some((dir_a, dir_b, app, state)) = cross_fs_test_app() else {
        eprintln!("skip: no distinct /dev/shm filesystem for EXDEV test");
        return;
    };
    let root_a = dir_a.path().join("a");
    let root_b = dir_b.path().join("b");
    let src_folder = root_a.join("docs");
    std::fs::create_dir_all(&src_folder).unwrap();
    std::fs::write(src_folder.join("file.txt"), b"copied").unwrap();
    let (cookie, csrf) = admin_cookie(&app).await;
    let commit_guard = state.db.drive_lock("a").lock_owned().await;
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "a",
                "from_path": "docs",
                "to_drive": "b",
                "to_path": "",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let dest_folder = root_b.join("docs");
    // Give the job time to copy into staging and reach the lock wait.
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(
        !dest_folder.exists(),
        "nothing publishes while the job waits for both drive locks in \
         sorted order before publication"
    );
    assert!(
        state.db.drive_lock("b").try_lock_owned().is_ok(),
        "the waiting job holds no drive lock, so an opposite-direction \
         move can take the destination lock first instead of deadlocking"
    );
    let cancelled = call(
        &app,
        json_req(
            Method::DELETE,
            &format!("/api/v1/jobs/{id}"),
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(cancelled.status(), 200);
    drop(commit_guard);

    let mut final_state = String::new();
    for _ in 0..200 {
        let res = call(
            &app,
            json_req(
                Method::GET,
                &format!("/api/v1/jobs/{id}"),
                "",
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        final_state = v["state"].as_str().unwrap_or("").to_string();
        if final_state != "running" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(final_state, "cancelled", "the move never settled");
    assert!(
        src_folder.join("file.txt").is_file(),
        "the source folder stayed put"
    );
    assert!(
        !dest_folder.exists(),
        "the published folder was rolled back"
    );
    assert!(
        state.db.drive_lock("b").try_lock_owned().is_ok(),
        "the destination lock is free after the rollback"
    );
}

/// A cross-drive folder move takes both drive locks (in sorted
/// order) before it copies anything: while the destination drive
/// lock is held by someone else, the job waits holding the
/// sorted-first source lock, no staging tree has been created on
/// the destination drive, and no byte of the source has been read.
/// That is what keeps an edit landing on the source after the copy
/// from being trashed with the move still reporting success: there
/// is no unlocked copy phase for it to land in.
#[tokio::test]
async fn a_cross_drive_folder_move_locks_both_drives_before_copying() {
    let Some((dir_a, dir_b, app, state)) = cross_fs_test_app() else {
        eprintln!("skip: no distinct /dev/shm filesystem for EXDEV test");
        return;
    };
    let root_a = dir_a.path().join("a");
    let root_b = dir_b.path().join("b");
    let src_folder = root_a.join("docs");
    std::fs::create_dir_all(&src_folder).unwrap();
    std::fs::write(src_folder.join("file.txt"), b"copied").unwrap();
    let (cookie, csrf) = admin_cookie(&app).await;
    let dest_guard = state.db.drive_lock("b").lock_owned().await;
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "a",
                "from_path": "docs",
                "to_drive": "b",
                "to_path": "",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    let drive_held = |drive: &str| match state.db.drive_lock(drive).try_lock_owned() {
        Ok(guard) => {
            drop(guard);
            false
        }
        Err(_) => true,
    };
    let mut reached_lock_wait = false;
    for _ in 0..100 {
        if drive_held("a") {
            reached_lock_wait = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        reached_lock_wait,
        "the move reaches its sorted lock wait holding the source drive"
    );
    assert!(
        !root_b.join("docs").exists(),
        "nothing publishes while the move waits for the destination lock"
    );
    let staging_started = std::fs::read_dir(&root_b)
        .unwrap()
        .filter_map(|e| e.ok())
        .any(|e| e.file_name().to_string_lossy().contains("-job-"));
    assert!(
        !staging_started,
        "no staging tree is built before both drive locks are held, \
         so no source byte is copied before the source lock is taken"
    );
    assert!(
        src_folder.join("file.txt").is_file(),
        "the source folder stayed put while the move waited"
    );
    drop(dest_guard);

    let mut final_state = String::new();
    for _ in 0..200 {
        final_state = state.job_manager.get(&id).unwrap().unwrap().state;
        if final_state != "running" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(final_state, "done", "the move settled once the lock freed");
    assert_eq!(
        std::fs::read(root_b.join("docs/file.txt")).unwrap(),
        b"copied",
        "the folder lands whole at the destination"
    );
    assert!(
        !src_folder.exists(),
        "the source folder was trashed only after the locked copy"
    );
}

/// A submission to a form a cross-drive move just published waits on
/// the form's publication lock while the job waits for the source
/// commit, instead of creating an answers database under the new
/// document first. When the commit then refuses and the job rolls
/// back, the submission finds the form gone and no answers database
/// is orphaned at the destination.
#[tokio::test]
async fn a_submission_waits_for_the_publication_lock_behind_a_cross_drive_form_move() {
    let Some((dir_a, dir_b, app, state)) = cross_fs_test_app() else {
        eprintln!("skip: no distinct /dev/shm filesystem for EXDEV test");
        return;
    };
    let root_a = dir_a.path().join("a");
    let root_b = dir_b.path().join("b");
    let form = root_a.join("rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_db_for(&root_a, &form).unwrap();
    {
        let mut store = crate::api::forms::store::FormStore::open(&answers).unwrap();
        store
            .insert("r1", "", crate::db::now_unix(), &serde_json::Map::new())
            .unwrap();
    }
    let uploads = crate::api::forms::files_dir_for(&root_a, &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("upload.txt"), b"attachment").unwrap();
    let token = "respond-token-publication-test";
    {
        let conn = state.db.lock().unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO users (id, username, display_name, password_hash, role, created_at, updated_at) \
             VALUES ('linkowner', 'linkowner', 'Link Owner', 'unused', 'admin', 0, 0)",
            [],
        )
        .unwrap();
        crate::db::insert_access_link(
            &conn,
            &crate::db::AccessLinkRow {
                id: "publication-link".to_string(),
                token_hash: blake3::hash(token.as_bytes()).to_hex().to_string(),
                token: token.to_string(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "b".to_string(),
                path: "rsvp.lunaform".to_string(),
                album_id: String::new(),
                caps: crate::access::CAP_RESPOND,
                password_hash: String::new(),
                expires_at: None,
                created_by: "linkowner".to_string(),
                created_at: 0,
            },
        )
        .unwrap();
    }
    let (cookie, csrf) = admin_cookie(&app).await;
    let commit_guard = crate::api::forms::form_publication_lock(&form)
        .lock_owned()
        .await;
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "a",
                "from_path": "rsvp.lunaform",
                "to_drive": "b",
                "to_path": "",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let dest = root_b.join("rsvp.lunaform");
    let dest_answers = crate::api::forms::responses_db_for(&root_b, &dest).unwrap();
    let dest_uploads = crate::api::forms::files_dir_for(&root_b, &dest).unwrap();
    for _ in 0..200 {
        if dest_answers.is_file() && dest_uploads.join("upload.txt").is_file() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        dest_answers.is_file() && dest_uploads.join("upload.txt").is_file(),
        "the form and its companions were copied before the source commit"
    );

    let app2 = app.clone();
    let uri = format!("/s/{token}/respond");
    let mut submission = tokio::spawn(async move {
        let req = json_req(Method::POST, &uri, r#"{"answers":{}}"#, None, None);
        call(&app2, req).await.status()
    });
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(300), &mut submission)
            .await
            .is_err(),
        "the submission waits behind the job's publication lock"
    );

    {
        let conn = state.db.lock().unwrap();
        files::note_trash_form_staging_state(
            &conn,
            "op-publication-cross",
            "a",
            "rsvp.lunaform",
            "rsvp.lunaform",
            "1-rsvp.lunaform",
            None,
            None,
            &[],
        )
        .unwrap();
    }
    drop(commit_guard);
    let status = tokio::time::timeout(std::time::Duration::from_secs(5), &mut submission)
        .await
        .expect("the submission settles after the rollback")
        .unwrap();
    assert_ne!(
        status,
        StatusCode::OK,
        "the submission finds the rolled-back form gone, not a live form \
         whose answers database it just created"
    );

    let mut final_state = String::new();
    for _ in 0..200 {
        let res = call(
            &app,
            json_req(
                Method::GET,
                &format!("/api/v1/jobs/{id}"),
                "",
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        final_state = v["state"].as_str().unwrap_or("").to_string();
        if final_state != "running" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(final_state, "error", "the move never settled");
    assert!(form.exists(), "the staged source stayed put");
    assert!(!dest.exists(), "the partial document was removed");
    assert!(
        !dest_answers.exists(),
        "no answers database was orphaned at the destination"
    );
    assert!(
        !dest_uploads.exists(),
        "the copied uploads folder was removed"
    );
}

/// A submission accepted on the source form after the cross-drive copy
/// took its answers snapshot must still land at the destination: the
/// commit re-snapshots the companions under the source form's
/// publication lock before trashing the source, instead of stranding
/// the late answer in Trash.
#[tokio::test]
async fn a_cross_drive_move_captures_answers_submitted_after_the_snapshot() {
    let Some((dir_a, dir_b, app, _state)) = cross_fs_test_app() else {
        eprintln!("skip: no distinct /dev/shm filesystem for EXDEV test");
        return;
    };
    let root_a = dir_a.path().join("a");
    let root_b = dir_b.path().join("b");
    let form = root_a.join("rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    let answers = crate::api::forms::responses_db_for(&root_a, &form).unwrap();
    {
        let mut store = crate::api::forms::store::FormStore::open(&answers).unwrap();
        store
            .insert("r1", "", crate::db::now_unix(), &serde_json::Map::new())
            .unwrap();
    }
    let uploads = crate::api::forms::files_dir_for(&root_a, &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("upload.txt"), b"attachment").unwrap();
    let (cookie, csrf) = admin_cookie(&app).await;
    // Hold the source form's publication lock so the job pauses at its
    // commit, after the copy-time snapshot already published.
    let commit_guard = crate::api::forms::form_publication_lock(&form)
        .lock_owned()
        .await;
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "a",
                "from_path": "rsvp.lunaform",
                "to_drive": "b",
                "to_path": "",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let dest = root_b.join("rsvp.lunaform");
    let dest_answers = crate::api::forms::responses_db_for(&root_b, &dest).unwrap();
    let dest_uploads = crate::api::forms::files_dir_for(&root_b, &dest).unwrap();
    for _ in 0..200 {
        if dest_answers.is_file() && dest_uploads.join("upload.txt").is_file() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        dest_answers.is_file() && dest_uploads.join("upload.txt").is_file(),
        "the copy-time snapshot published before the commit"
    );
    // A late submission lands on the source after that snapshot, while
    // the job is paused before its commit.
    {
        let mut store = crate::api::forms::store::FormStore::open(&answers).unwrap();
        store
            .insert("r2", "", crate::db::now_unix(), &serde_json::Map::new())
            .unwrap();
    }
    std::fs::write(uploads.join("late.txt"), b"late attachment").unwrap();
    drop(commit_guard);

    let mut final_state = String::new();
    for _ in 0..200 {
        let res = call(
            &app,
            json_req(
                Method::GET,
                &format!("/api/v1/jobs/{id}"),
                "",
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        final_state = v["state"].as_str().unwrap_or("").to_string();
        if final_state != "running" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(final_state, "done", "the move settled");
    assert!(dest.is_file(), "the destination form landed");
    assert!(!form.exists(), "the source form was trashed");
    let store = crate::api::forms::store::FormStore::open(&dest_answers).unwrap();
    assert!(
        store.get("r1").unwrap().is_some(),
        "the snapshot answer is at the destination"
    );
    assert!(
        store.get("r2").unwrap().is_some(),
        "the late answer submitted after the snapshot is at the destination"
    );
    assert_eq!(
        std::fs::read(dest_uploads.join("late.txt")).unwrap(),
        b"late attachment",
        "the late upload is at the destination"
    );
}

/// Once a cross-drive move has purged its trash source, the destination
/// is the only copy left: a failure to mark the job done afterwards
/// must not send it through rollback and delete that only copy.
#[tokio::test]
async fn a_move_out_of_trash_keeps_its_destination_when_marking_done_fails() {
    let Some((dir_a, dir_b, app, state)) = cross_fs_test_app() else {
        eprintln!("skip: no distinct /dev/shm filesystem for EXDEV test");
        return;
    };
    let root_a = dir_a.path().join("a");
    let root_b = dir_b.path().join("b");
    std::fs::write(root_a.join("note.txt"), b"only copy").unwrap();
    let trash_rel = {
        let conn = state.db.lock().unwrap();
        files::delete_to_trash(&conn, "a", "note.txt").unwrap()
    };
    let (cookie, csrf) = admin_cookie(&app).await;
    // Hold the sorted-first drive lock so the job pauses just before
    // publication, then make its done-state write fail.
    let commit_guard = state.db.drive_lock("a").lock_owned().await;
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "a",
                "from_path": trash_rel,
                "to_drive": "b",
                "to_path": "",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    {
        let conn = state.db.lock().unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_job_done_test BEFORE UPDATE ON jobs \
             WHEN NEW.state = 'done' \
             BEGIN SELECT RAISE(ABORT, 'done write failed'); END",
        )
        .unwrap();
    }
    drop(commit_guard);

    // The job holds the destination lock until its guards clear at the
    // end; once free, any rollback would already have run.
    for _ in 0..250 {
        if state.db.drive_lock("b").try_lock_owned().is_ok() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let dest = root_b.join("note.txt");
    assert_eq!(
        std::fs::read(&dest).unwrap(),
        b"only copy",
        "the destination survives as the only copy after the source purge"
    );
    let prefix = crate::drives::drive_db::prefix_for(&root_a).unwrap();
    let trash_dir = root_a.join(format!("{prefix}-trash"));
    let leftovers: Vec<String> = match std::fs::read_dir(&trash_dir) {
        Ok(read) => read
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect(),
        Err(_) => Vec::new(),
    };
    assert!(
        leftovers.is_empty(),
        "the trash source was purged: {leftovers:?}"
    );
}

/// A cancel that arrives while a queued move waits for the drive lock must
/// stop it before the rename commits.
#[tokio::test]
async fn a_cancel_while_waiting_for_the_drive_lock_stops_a_rename() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("archive")).unwrap();
    std::fs::write(mount.path().join("note.txt"), b"stay put").unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;
    // Hold the lock the move needs while it is already queued.
    let guard = state.db.drive_lock("photos").lock_owned().await;
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "photos",
                "from_path": "note.txt",
                "to_drive": "photos",
                "to_path": "archive",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    let cancelled = call(
        &app,
        json_req(
            Method::DELETE,
            &format!("/api/v1/jobs/{id}"),
            "",
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(cancelled.status(), 200);
    drop(guard);

    let mut final_state = String::new();
    for _ in 0..200 {
        let res = call(
            &app,
            json_req(
                Method::GET,
                &format!("/api/v1/jobs/{id}"),
                "",
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        final_state = v["state"].as_str().unwrap_or("").to_string();
        if final_state != "running" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(final_state, "cancelled");
    assert_eq!(
        std::fs::read(mount.path().join("note.txt")).unwrap(),
        b"stay put",
        "the cancelled move never renamed the file"
    );
    assert!(!mount.path().join("archive/note.txt").exists());
}

/// A same-filesystem move between two drives renames in place, and
/// takes BOTH drive locks in sorted order to do it: while the
/// destination drive lock is held by someone else the rename does
/// not land, even though the source drive lock is free for the job
/// to take first. Holding only the source lock let the rename land
/// in a destination folder another job had just published, racing
/// that job's rollback (which deletes by the folder's unchanged
/// root identity) and losing the moved file with it.
#[tokio::test]
async fn a_same_filesystem_cross_drive_rename_waits_for_the_destination_drive_lock() {
    let (dir, app, state) = same_fs_cross_drive_test_app();
    let root_a = dir.path().join("a");
    let root_b = dir.path().join("b");
    std::fs::write(root_a.join("note.txt"), b"rename across drives").unwrap();
    let (cookie, csrf) = admin_cookie(&app).await;
    let dest_guard = state.db.drive_lock("b").lock_owned().await;
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "a",
                "from_path": "note.txt",
                "to_drive": "b",
                "to_path": "",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    let drive_held = |drive: &str| match state.db.drive_lock(drive).try_lock_owned() {
        Ok(guard) => {
            drop(guard);
            false
        }
        Err(_) => true,
    };
    let mut reached_lock_wait = false;
    for _ in 0..100 {
        if drive_held("a") {
            reached_lock_wait = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        reached_lock_wait,
        "the rename reaches its sorted lock wait holding the source drive"
    );
    assert_eq!(
        std::fs::read(root_a.join("note.txt")).unwrap(),
        b"rename across drives",
        "the rename does not land while the destination drive lock is held"
    );
    assert!(
        !root_b.join("note.txt").exists(),
        "nothing renamed into the destination while its lock was held"
    );
    drop(dest_guard);

    let mut final_state = String::new();
    for _ in 0..200 {
        final_state = state.job_manager.get(&id).unwrap().unwrap().state;
        if final_state != "running" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(
        final_state, "done",
        "the rename settled once the lock freed"
    );
    assert!(!root_a.join("note.txt").exists(), "the source renamed away");
    assert_eq!(
        std::fs::read(root_b.join("note.txt")).unwrap(),
        b"rename across drives",
        "the file lands whole at the destination"
    );
}

/// A same-filesystem move rechecks both permissions once it holds the
/// drive locks, immediately before the rename: a member whose source
/// and destination grants are revoked while the move waits for the
/// destination lock must not rename anyway once the lock frees.
#[tokio::test]
async fn a_same_filesystem_move_rechecks_permissions_revoked_while_waiting_for_the_lock() {
    let (dir, app, state) = same_fs_cross_drive_test_app();
    let root_a = dir.path().join("a");
    let root_b = dir.path().join("b");
    std::fs::write(root_a.join("note.txt"), b"stay put").unwrap();
    let (sam_cookie, sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = state.db.lock().unwrap();
        for (id, drive) in [("g-sam-a", "a"), ("g-sam-b", "b")] {
            crate::db::insert_access_member(
                &conn,
                &crate::db::AccessMemberRow {
                    id: id.into(),
                    subject_kind: crate::access::KIND_PATH.into(),
                    drive_id: drive.into(),
                    path: String::new(),
                    album_id: String::new(),
                    user_id: sam_id.clone(),
                    caps: crate::access::CAP_ALL,
                    created_by: "test".into(),
                },
            )
            .unwrap();
        }
    }
    let dest_guard = state.db.drive_lock("b").lock_owned().await;
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "a",
                "from_path": "note.txt",
                "to_drive": "b",
                "to_path": "",
            })
            .to_string(),
            Some(&sam_cookie),
            Some(&sam_csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    // The sorted lock order takes "a" first: once the job holds it, the
    // enqueue-time and run-start checks are behind it and it is waiting
    // only on the destination lock this test holds.
    let drive_held = |drive: &str| match state.db.drive_lock(drive).try_lock_owned() {
        Ok(guard) => {
            drop(guard);
            false
        }
        Err(_) => true,
    };
    let mut reached_lock_wait = false;
    for _ in 0..100 {
        if drive_held("a") {
            reached_lock_wait = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        reached_lock_wait,
        "the rename reaches its sorted lock wait holding the source drive"
    );
    {
        let conn = state.db.lock().unwrap();
        conn.execute(
            "DELETE FROM access_members WHERE user_id = ?1",
            rusqlite::params![sam_id],
        )
        .unwrap();
    }
    drop(dest_guard);

    let mut final_row = None;
    for _ in 0..200 {
        final_row = Some(state.job_manager.get(&id).unwrap().unwrap());
        if final_row.as_ref().unwrap().state != "running" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let final_row = final_row.unwrap();
    assert_eq!(final_row.state, "error", "the move never settled");
    assert_eq!(
        final_row.error, "You no longer have permission to do this.",
        "the revoked grants refuse the rename under the locks"
    );
    assert_eq!(
        std::fs::read(root_a.join("note.txt")).unwrap(),
        b"stay put",
        "the refused rename leaves the source in place"
    );
    assert!(
        !root_b.join("note.txt").exists(),
        "nothing renamed into the destination after the grants were revoked"
    );
}

/// A same-filesystem form move whose grant update fails rolls the whole
/// move back: the document returns to the source and its answers and
/// uploads come back with it, leaving nothing beside the destination.
#[tokio::test]
async fn a_same_filesystem_form_move_rolls_companions_back_when_the_grant_update_fails() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    std::fs::create_dir_all(mount.path().join("archive")).unwrap();
    let form = mount.path().join("forms/rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    // Adopt the drive before resolving either companion path: both lookups
    // read the drive layout from its marker, which this call creates.
    let (_dir, app, state) = test_app_with_state(mount.path());
    let answers = crate::api::forms::responses_db_for(mount.path(), &form).unwrap();
    {
        let mut store = crate::api::forms::store::FormStore::open(&answers).unwrap();
        store
            .insert("r1", "", crate::db::now_unix(), &serde_json::Map::new())
            .unwrap();
    }
    let uploads = crate::api::forms::files_dir_for(mount.path(), &form).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    std::fs::write(uploads.join("upload.txt"), b"attachment").unwrap();
    let (_sam_cookie, _sam_csrf, sam_id) = admin_and_sam(&app).await;
    let (cookie, csrf) = admin_login(&app).await;
    {
        let conn = state.db.lock().unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-form".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "forms/rsvp.lunaform".into(),
                album_id: String::new(),
                user_id: sam_id,
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_grant_repath_test BEFORE UPDATE ON access_members \
             WHEN OLD.path = 'forms/rsvp.lunaform' \
             BEGIN SELECT RAISE(ABORT, 'grant update failed'); END",
        )
        .unwrap();
    }
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/jobs",
            &serde_json::json!({
                "kind": "move",
                "from_drive": "photos",
                "from_path": "forms/rsvp.lunaform",
                "to_drive": "photos",
                "to_path": "archive",
            })
            .to_string(),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    let mut final_state = String::new();
    for _ in 0..200 {
        final_state = state.job_manager.get(&id).unwrap().unwrap().state;
        if final_state != "running" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(
        final_state, "error",
        "the grant failure settles the move as an error"
    );
    assert_eq!(
        std::fs::read(&form).unwrap(),
        b"{}",
        "the document itself rolled back to the source"
    );
    assert!(
        answers.is_file(),
        "the answers database rolled back to the source"
    );
    {
        let store = crate::api::forms::store::FormStore::open(&answers).unwrap();
        assert!(
            store.get("r1").unwrap().is_some(),
            "the rolled-back answers are the moved ones"
        );
    }
    assert_eq!(
        std::fs::read(uploads.join("upload.txt")).unwrap(),
        b"attachment",
        "the uploads folder rolled back to the source"
    );
    let dest = mount.path().join("archive/rsvp.lunaform");
    let dest_answers = crate::api::forms::responses_db_for(mount.path(), &dest).unwrap();
    let dest_uploads = crate::api::forms::files_dir_for(mount.path(), &dest).unwrap();
    assert!(!dest.exists(), "no document is left at the destination");
    assert!(
        !dest_answers.exists(),
        "no answers database is stranded at the destination"
    );
    assert!(
        !dest_uploads.exists(),
        "no uploads folder is stranded at the destination"
    );
}

/// A share-link upload completing over a form whose delete is still staged
/// must get the same retryable 409 the signed-in endpoint returns, not a
/// 500: the browser cancels the session on any other answer and discards
/// every chunk. Once staging clears, the same session completes.
#[tokio::test]
async fn a_share_link_upload_complete_reports_a_staged_form_as_retryable() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("forms")).unwrap();
    std::fs::write(mount.path().join("forms/rsvp.lunaform"), b"original").unwrap();
    let (_dir, app, state) = test_app_with_state(mount.path());
    let (cookie, csrf) = admin_cookie(&app).await;

    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/access/links",
            r#"{"kind":"folder","drive_id":"photos","path":"forms","caps":"full"}"#,
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let link: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let token = link["token"].as_str().unwrap().to_string();

    let res = call(
        &app,
        json_req(
            Method::POST,
            &format!("/s/{token}/upload"),
            r#"{"name":"rsvp.lunaform","size":11}"#,
            None,
            None,
        ),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let up: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let upload_id = up["upload_id"].as_str().unwrap().to_string();

    // Stage the form's delete after the session opened, as a concurrent
    // delete would.
    {
        let conn = state.db.lock().unwrap();
        files::note_trash_form_staging_state(
            &conn,
            "op-public-upload",
            "photos",
            "forms/rsvp.lunaform",
            "forms/rsvp.lunaform",
            "1-rsvp.lunaform",
            None,
            None,
            &[],
        )
        .unwrap();
    }
    let mut chunk = HttpReq::builder()
        .method(Method::PUT)
        .uri(format!("/s/{token}/upload/{upload_id}"))
        .header("content-type", "application/octet-stream")
        .header("content-range", "bytes 0-10/11")
        .body(Body::from("replacement"))
        .unwrap();
    chunk.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, chunk).await;
    assert_eq!(res.status(), 200);

    let complete = |app: axum::Router, token: String, upload_id: String| async move {
        call(
            &app,
            json_req(
                Method::POST,
                &format!("/s/{token}/upload/{upload_id}/complete?overwrite=1"),
                "{}",
                None,
                None,
            ),
        )
        .await
    };
    let res = complete(app.clone(), token.clone(), upload_id.clone()).await;
    assert_eq!(
        res.status(),
        StatusCode::CONFLICT,
        "a staged form must answer the retryable conflict, not its upload error"
    );
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let err: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(err["code"].as_str(), Some("form_staging_busy"));
    assert_eq!(
        std::fs::read(mount.path().join("forms/rsvp.lunaform")).unwrap(),
        b"original",
        "the staged form was not overwritten"
    );

    // The session survived the refusal: clearing the staging journal lets
    // the very same upload complete.
    {
        let conn = state.db.lock().unwrap();
        conn.execute("DELETE FROM trash_form_staging", []).unwrap();
    }
    let res = complete(app, token, upload_id).await;
    assert_eq!(res.status(), 200);
    assert_eq!(
        std::fs::read(mount.path().join("forms/rsvp.lunaform")).unwrap(),
        b"replacement"
    );
}

/// A recursive WebDAV COPY over HTTP builds under a staging tree and
/// publishes the whole replacement at once: the overwritten folder lands
/// in Trash as one entry, its shares die with it, and no staging tree is
/// left beside the destination.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dav_recursive_copy_over_existing_folder_publishes_the_staging_tree() {
    use base64::Engine;
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("src/sub")).unwrap();
    std::fs::write(mount.path().join("src/f.txt"), b"new").unwrap();
    std::fs::write(mount.path().join("src/sub/g.txt"), b"nested").unwrap();
    std::fs::create_dir_all(mount.path().join("dest")).unwrap();
    std::fs::write(mount.path().join("dest/old.txt"), b"old").unwrap();

    // The same app the dav module's own tests build: file API plus the
    // DAV router, so the request runs through dav-server for real.
    let dir = tempfile::tempdir().unwrap();
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    let prefix = luna_core::marker::pick_prefix(mount.path()).unwrap();
    crate::drives::drive_db::create(
        mount.path(),
        &luna_core::marker::Marker::new("photos", "Photos"),
        &prefix,
    )
    .unwrap();
    crate::db::upsert_drive(
        &conn,
        "photos",
        "Photos",
        "as_is",
        "ext4",
        "sda",
        mount.path().to_str().unwrap(),
    )
    .unwrap();
    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = crate::AppState::new(conn, drive_manager, dir.path());
    let app = api::router()
        .merge(crate::files::dav::router())
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::auth::guard,
        ))
        .with_state(state.clone());
    let (_sam_cookie, _sam_csrf, sam_id) = admin_and_sam(&app).await;
    {
        let conn = state.db.lock().unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-dav-dest".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "dest".into(),
                album_id: String::new(),
                user_id: sam_id.clone(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }

    // A device token for max, presented as the Basic password.
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/auth/login",
            r#"{"username":"max","password":"hunter22hunter1"}"#,
            None,
            None,
        ),
    )
    .await;
    let (session, csrf) = auth_cookies(&res);
    let cookie = cookie_header(&session, &csrf);
    let res = call(
        &app,
        json_req(
            Method::POST,
            "/api/v1/device-tokens",
            r#"{"name":"Finder on the kitchen Mac"}"#,
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200, "device token creation");
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let token = v["token"].as_str().unwrap().to_string();
    let basic = format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(format!("max:{token}"))
    );

    let mut req = HttpReq::builder()
        .method(Method::from_bytes(b"COPY").unwrap())
        .uri("/dav/photos/src")
        .header("authorization", basic)
        .header("destination", "/dav/photos/dest")
        .body(Body::empty())
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, req).await;
    assert!(
        res.status().is_success() || res.status() == StatusCode::MULTI_STATUS,
        "recursive COPY failed: {}",
        res.status()
    );
    let _ = axum::body::to_bytes(res.into_body(), 1 << 20).await;

    assert_eq!(
        std::fs::read(mount.path().join("dest/f.txt")).unwrap(),
        b"new"
    );
    assert_eq!(
        std::fs::read(mount.path().join("dest/sub/g.txt")).unwrap(),
        b"nested"
    );
    assert!(!mount.path().join("dest/old.txt").exists());
    // The replaced folder's member grant died with the publish.
    {
        let conn = state.db.lock().unwrap();
        let paths: Vec<String> = crate::db::list_access_members_for_user(&conn, &sam_id)
            .unwrap()
            .into_iter()
            .map(|r| r.path)
            .collect();
        assert!(
            !paths.contains(&"dest".to_string()),
            "a successful COPY must revoke the replaced folder's grant: {paths:?}"
        );
    }
    // One trash entry for the original folder, and no staging tree left.
    let trash = mount.path().join(format!("{prefix}-trash"));
    let entries: Vec<String> = std::fs::read_dir(&trash)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries.len(), 1, "one trash entry: {entries:?}");
    assert!(entries[0].ends_with("-dest"), "{entries:?}");
    let names: Vec<String> = std::fs::read_dir(mount.path())
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert!(
        !names.iter().any(|n| n.contains("-copy.")),
        "no staging tree is left behind: {names:?}"
    );
}

/// Log in and mint a device token, presented as the Basic password the
/// way WebDAV clients authenticate.
async fn dav_device_basic(
    app: &axum::Router,
    username: &str,
    password: &str,
    token_name: &str,
) -> String {
    use base64::Engine;
    let res = call(
        app,
        json_req(
            Method::POST,
            "/api/v1/auth/login",
            &format!(r#"{{"username":"{username}","password":"{password}"}}"#),
            None,
            None,
        ),
    )
    .await;
    assert_eq!(res.status(), 200, "login {username}");
    let (session, csrf) = auth_cookies(&res);
    let cookie = cookie_header(&session, &csrf);
    let res = call(
        app,
        json_req(
            Method::POST,
            "/api/v1/device-tokens",
            &format!(r#"{{"name":"{token_name}"}}"#),
            Some(&cookie),
            Some(&csrf),
        ),
    )
    .await;
    assert_eq!(res.status(), 200, "device token creation");
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let token = v["token"].as_str().unwrap().to_string();
    format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(format!("{username}:{token}"))
    )
}

/// The app the DAV tests build (file API plus the DAV router, so requests
/// run through dav-server for real) with max and sam registered. Returns
/// the setup dir to keep alive, the app, state, max's Basic credentials,
/// sam's user id and the drive's marker prefix.
async fn dav_copy_setup(
    mount: &std::path::Path,
) -> (
    tempfile::TempDir,
    axum::Router,
    crate::AppState,
    String,
    String,
    String,
) {
    let dir = tempfile::tempdir().unwrap();
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    let prefix = luna_core::marker::pick_prefix(mount).unwrap();
    crate::drives::drive_db::create(
        mount,
        &luna_core::marker::Marker::new("photos", "Photos"),
        &prefix,
    )
    .unwrap();
    crate::db::upsert_drive(
        &conn,
        "photos",
        "Photos",
        "as_is",
        "ext4",
        "sda",
        mount.to_str().unwrap(),
    )
    .unwrap();
    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = crate::AppState::new(conn, drive_manager, dir.path());
    let app = api::router()
        .merge(crate::files::dav::router())
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::auth::guard,
        ))
        .with_state(state.clone());
    let (_sam_cookie, _sam_csrf, sam_id) = admin_and_sam(&app).await;
    let basic = dav_device_basic(&app, "max", "hunter22hunter1", "Finder on the kitchen Mac").await;
    (dir, app, state, basic, sam_id, prefix)
}

fn dav_trash_names(mount: &std::path::Path, prefix: &str) -> Vec<String> {
    match std::fs::read_dir(mount.join(format!("{prefix}-trash"))) {
        Ok(read) => read
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect(),
        Err(_) => Vec::new(),
    }
}

fn dav_root_names(mount: &std::path::Path) -> Vec<String> {
    std::fs::read_dir(mount)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect()
}

/// A COPY destination spelled "/dav//photos/..." normalizes in dav-server
/// before the drive prefix matches, so it must still be recognized as
/// this request's COPY and stage its tree: copying a private folder
/// that way keeps the copy private instead of building a plain folder
/// at the live destination.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dav_copy_with_doubled_slash_destination_stages_the_copy() {
    let mount = tempfile::tempdir().unwrap();
    let (_dir, app, state, _basic_max, sam_id, _prefix) = dav_copy_setup(mount.path()).await;
    {
        let conn = state.db.lock().unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-dav-root".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "".into(),
                album_id: String::new(),
                user_id: sam_id.clone(),
                caps: crate::access::CAP_ALL,
                created_by: "test".into(),
            },
        )
        .unwrap();
        crate::files::mkdir_as(&conn, "photos", "Vault", Some(&sam_id)).unwrap();
    }
    let vault_disk = mount
        .path()
        .join(crate::private::disk_leaf(mount.path(), "Vault").unwrap());
    std::fs::write(vault_disk.join("plain.txt"), b"plain").unwrap();
    let basic_sam = dav_device_basic(&app, "sam", "hunter22hunter1", "Sam laptop").await;

    let mut req = HttpReq::builder()
        .method(Method::from_bytes(b"COPY").unwrap())
        .uri("/dav/photos/Vault")
        .header("authorization", basic_sam)
        .header("destination", "/dav//photos/Vault copy")
        .body(Body::empty())
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, req).await;
    assert_eq!(
        res.status(),
        StatusCode::CREATED,
        "a doubled-slash destination must copy like any other: {}",
        res.status()
    );
    let _ = axum::body::to_bytes(res.into_body(), 1 << 20).await;

    assert_eq!(
        crate::private::item_at(mount.path(), "Vault copy").map(|i| i.owner),
        Some(sam_id.clone()),
        "the copy of a private folder stays private"
    );
    assert_eq!(
        std::fs::read(mount.path().join(crate::private::disk_rel(
            mount.path(),
            "Vault copy/plain.txt"
        )))
        .unwrap(),
        b"plain"
    );
    assert!(
        !mount.path().join("Vault copy").exists(),
        "no plain folder may appear at the live destination"
    );
    assert!(
        !dav_root_names(mount.path())
            .iter()
            .any(|n| n.contains("-copy.")),
        "no staging tree is left behind"
    );
}

/// A recursive COPY over HTTP whose source holds a child this filesystem
/// rejects at metadata time (a backslash in the name) reports that child
/// in a 207 and must keep the original destination folder exactly as it
/// was: no partial staging tree may publish over it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dav_recursive_copy_with_an_unacceptable_child_keeps_the_original_folder() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("src")).unwrap();
    std::fs::write(mount.path().join("src/f.txt"), b"new").unwrap();
    std::fs::write(mount.path().join("src").join("bad\\name.txt"), b"bad").unwrap();
    std::fs::create_dir_all(mount.path().join("dest")).unwrap();
    std::fs::write(mount.path().join("dest/old.txt"), b"old").unwrap();
    let (_dir, app, state, basic, sam_id, prefix) = dav_copy_setup(mount.path()).await;
    {
        let conn = state.db.lock().unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-dav-dest-bad-child".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "dest".into(),
                album_id: String::new(),
                user_id: sam_id.clone(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }

    let mut req = HttpReq::builder()
        .method(Method::from_bytes(b"COPY").unwrap())
        .uri("/dav/photos/src")
        .header("authorization", basic)
        .header("destination", "/dav/photos/dest")
        .body(Body::empty())
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, req).await;
    assert_eq!(
        res.status(),
        StatusCode::MULTI_STATUS,
        "the rejected child is reported per item"
    );
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let text = String::from_utf8_lossy(&body);
    assert!(text.contains("403"), "the rejected child status: {text}");

    assert_eq!(
        std::fs::read(mount.path().join("dest/old.txt")).unwrap(),
        b"old",
        "the original folder must survive the failed COPY"
    );
    assert!(
        !mount.path().join("dest/f.txt").exists(),
        "no partial replacement tree may publish"
    );
    assert!(
        dav_trash_names(mount.path(), &prefix).is_empty(),
        "the original folder must not be left in Trash"
    );
    {
        let conn = state.db.lock().unwrap();
        let paths: Vec<String> = crate::db::list_access_members_for_user(&conn, &sam_id)
            .unwrap()
            .into_iter()
            .map(|r| r.path)
            .collect();
        assert!(
            paths.contains(&"dest".to_string()),
            "a failed COPY must keep the destination grant: {paths:?}"
        );
    }
    assert!(
        !dav_root_names(mount.path())
            .iter()
            .any(|n| n.contains("-copy.")),
        "no staging tree is left behind"
    );
}

/// An absolute COPY destination spelled with backslashes is a separator
/// spelling dav-server accepts for http destinations. It must be resolved
/// to this request's COPY and stage its tree, not fall through to building
/// at the live destination.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dav_copy_with_backslash_absolute_destination_stages_the_copy() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("src")).unwrap();
    std::fs::write(mount.path().join("src/f.txt"), b"new").unwrap();
    std::fs::create_dir_all(mount.path().join("dest")).unwrap();
    std::fs::write(mount.path().join("dest/old.txt"), b"old").unwrap();
    let (_dir, app, state, basic, sam_id, prefix) = dav_copy_setup(mount.path()).await;
    {
        let conn = state.db.lock().unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-dav-dest-backslash".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "dest".into(),
                album_id: String::new(),
                user_id: sam_id.clone(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }

    let mut req = HttpReq::builder()
        .method(Method::from_bytes(b"COPY").unwrap())
        .uri("/dav/photos/src")
        .header("authorization", basic)
        .header("destination", r"http://luna.local/dav\photos\dest")
        .body(Body::empty())
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, req).await;
    assert!(
        res.status().is_success(),
        "a backslash absolute destination must copy like any other: {}",
        res.status()
    );
    let _ = axum::body::to_bytes(res.into_body(), 1 << 20).await;

    assert_eq!(
        std::fs::read(mount.path().join("dest/f.txt")).unwrap(),
        b"new",
        "the staged replacement tree published"
    );
    assert!(!mount.path().join("dest/old.txt").exists());
    {
        let conn = state.db.lock().unwrap();
        let paths: Vec<String> = crate::db::list_access_members_for_user(&conn, &sam_id)
            .unwrap()
            .into_iter()
            .map(|r| r.path)
            .collect();
        assert!(
            !paths.contains(&"dest".to_string()),
            "a successful COPY must revoke the replaced folder's grant: {paths:?}"
        );
    }
    let entries = dav_trash_names(mount.path(), &prefix);
    assert_eq!(entries.len(), 1, "one trash entry: {entries:?}");
    assert!(entries[0].ends_with("-dest"), "{entries:?}");
    assert!(
        !dav_root_names(mount.path())
            .iter()
            .any(|n| n.contains("-copy.")),
        "no staging tree is left behind"
    );
}

/// An absolute COPY destination holding a dot segment is folded by the
/// url parser dav-server uses ("a/../dest" resolves to "dest") before
/// dav-server sees it. This request's staging endpoint must resolve it
/// the same way, or the recursive COPY would miss its staging tree and
/// build at the live destination after dav-server cleared it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dav_copy_with_dot_segment_absolute_destination_stages_the_copy() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("src")).unwrap();
    std::fs::write(mount.path().join("src/f.txt"), b"new").unwrap();
    std::fs::create_dir_all(mount.path().join("dest")).unwrap();
    std::fs::write(mount.path().join("dest/old.txt"), b"old").unwrap();
    let (_dir, app, state, basic, sam_id, prefix) = dav_copy_setup(mount.path()).await;
    {
        let conn = state.db.lock().unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-dav-dest-dot-segment".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "dest".into(),
                album_id: String::new(),
                user_id: sam_id.clone(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }

    let mut req = HttpReq::builder()
        .method(Method::from_bytes(b"COPY").unwrap())
        .uri("/dav/photos/src")
        .header("authorization", basic)
        .header("destination", "http://luna.local/dav/photos/a/../dest")
        .body(Body::empty())
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, req).await;
    assert!(
        res.status().is_success(),
        "a dot-segment absolute destination must copy like any other: {}",
        res.status()
    );
    let _ = axum::body::to_bytes(res.into_body(), 1 << 20).await;

    assert_eq!(
        std::fs::read(mount.path().join("dest/f.txt")).unwrap(),
        b"new",
        "the staged replacement tree published"
    );
    assert!(!mount.path().join("dest/old.txt").exists());
    {
        let conn = state.db.lock().unwrap();
        let paths: Vec<String> = crate::db::list_access_members_for_user(&conn, &sam_id)
            .unwrap()
            .into_iter()
            .map(|r| r.path)
            .collect();
        assert!(
            !paths.contains(&"dest".to_string()),
            "a successful COPY must revoke the replaced folder's grant: {paths:?}"
        );
    }
    let entries = dav_trash_names(mount.path(), &prefix);
    assert_eq!(entries.len(), 1, "one trash entry: {entries:?}");
    assert!(entries[0].ends_with("-dest"), "{entries:?}");
    assert!(
        !dav_root_names(mount.path())
            .iter()
            .any(|n| n.contains("-copy.")),
        "no staging tree is left behind"
    );
}

/// An absolute COPY destination whose path segment decodes to a slash
/// ("dest%2Fold.txt") cannot be resolved the way dav-server resolves it:
/// dav-server rejects a decoded segment holding a separator, and this
/// request's COPY endpoint resolution rejects it too, before dav-server
/// runs. The COPY is refused up front, so the original destination
/// folder survives exactly as it was instead of being flushed to Trash
/// ahead of a live build.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dav_copy_with_unresolvable_destination_keeps_the_original_folder() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(mount.path().join("src")).unwrap();
    std::fs::write(mount.path().join("src/f.txt"), b"new").unwrap();
    std::fs::create_dir_all(mount.path().join("dest")).unwrap();
    std::fs::write(mount.path().join("dest/old.txt"), b"old").unwrap();
    let (_dir, app, state, basic, sam_id, prefix) = dav_copy_setup(mount.path()).await;
    {
        let conn = state.db.lock().unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g-dav-dest-unresolvable".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "dest".into(),
                album_id: String::new(),
                user_id: sam_id.clone(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }

    let mut req = HttpReq::builder()
        .method(Method::from_bytes(b"COPY").unwrap())
        .uri("/dav/photos/src")
        .header("authorization", basic)
        .header("destination", "http://luna.local/dav/photos/dest%2Fold.txt")
        .body(Body::empty())
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, req).await;
    assert_eq!(
        res.status(),
        StatusCode::BAD_REQUEST,
        "an unresolvable destination must refuse the COPY"
    );
    let _ = axum::body::to_bytes(res.into_body(), 1 << 20).await;

    assert_eq!(
        std::fs::read(mount.path().join("dest/old.txt")).unwrap(),
        b"old",
        "the original folder must survive the refused COPY"
    );
    assert!(!mount.path().join("dest/f.txt").exists());
    assert!(
        dav_trash_names(mount.path(), &prefix).is_empty(),
        "the original folder must not be left in Trash"
    );
    {
        let conn = state.db.lock().unwrap();
        let paths: Vec<String> = crate::db::list_access_members_for_user(&conn, &sam_id)
            .unwrap()
            .into_iter()
            .map(|r| r.path)
            .collect();
        assert!(
            paths.contains(&"dest".to_string()),
            "a refused COPY must keep the destination grant: {paths:?}"
        );
    }
    assert!(
        !dav_root_names(mount.path())
            .iter()
            .any(|n| n.contains("-copy.")),
        "no staging tree is left behind"
    );
}

use crate::api;
use crate::drives::DriveManager;
use crate::drives::mount::shared_mock;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Method, Request as HttpReq, StatusCode};
use serde_json::{Value, json};
use std::net::SocketAddr;
use tower::ServiceExt;
use uuid::Uuid;

const CLIENT: SocketAddr = SocketAddr::new(
    std::net::IpAddr::V4(std::net::Ipv4Addr::new(127, 0, 0, 1)),
    54321,
);

const FORM_DOC: &str = r#"{
    "version": 1,
    "title": "Family reunion RSVP",
    "settings": { "collecting": true, "allowEdits": true, "responseLimit": "one" },
    "questions": [
        { "id": "q_1", "type": "choice", "label": "Coming?", "required": true,
          "config": { "options": ["Yes", "No"] } }
    ]
}"#;

fn test_app(mount: &std::path::Path) -> (tempfile::TempDir, axum::Router, crate::AppState) {
    let dir = tempfile::tempdir().unwrap();
    let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
    crate::drives::drive_db::create(
        mount,
        &luna_core::marker::Marker::new("photos", "Photos"),
        &luna_core::marker::pick_prefix(mount).unwrap(),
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
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::api::public_limits::limit_public_requests,
        ))
        .with_state(state.clone());
    (dir, app, state)
}

/// Insert an access link row directly — tests shouldn't depend on the
/// link-management endpoint's shape while sharing is reworked.
/// The account the test links belong to. Luna answers share links only once
/// it has an account, and a real link always has one behind it.
fn ensure_link_creator(conn: &rusqlite::Connection) {
    conn.execute(
        "INSERT OR IGNORE INTO users (id, username, display_name, password_hash, role, created_at, updated_at)
         VALUES ('test', 'test', 'Test', 'unused', 'admin', 0, 0)",
        [],
    )
    .unwrap();
}

fn insert_link(state: &crate::AppState, path: &str, caps: i64) -> String {
    let token = Uuid::new_v4().simple().to_string();
    let conn = state.db.lock().unwrap();
    ensure_link_creator(&conn);
    crate::db::insert_access_link(
        &conn,
        &crate::db::AccessLinkRow {
            id: Uuid::new_v4().to_string(),
            token_hash: blake3::hash(token.as_bytes()).to_hex().to_string(),
            token: token.clone(),
            subject_kind: crate::access::KIND_PATH.into(),
            drive_id: "photos".into(),
            path: path.into(),
            album_id: String::new(),
            caps,
            password_hash: String::new(),
            expires_at: None,
            created_by: "test".into(),
            created_at: 0,
        },
    )
    .unwrap();
    token
}

fn req(method: Method, uri: &str, body: &str) -> HttpReq<Body> {
    let mut http = HttpReq::builder()
        .method(method)
        .uri(uri)
        .header("content-type", "application/json")
        .header("accept", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    http
}

async fn call(app: &axum::Router, r: HttpReq<Body>) -> axum::response::Response {
    app.clone().oneshot(r).await.unwrap()
}

async fn body_json(res: axum::response::Response) -> Value {
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    serde_json::from_slice(&body).unwrap()
}

#[tokio::test]
async fn respond_get_serves_the_form_not_the_bytes() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), FORM_DOC).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "rsvp.lunaform", crate::access::CAP_RESPOND);

    // GET /s/{token} must dispatch respond links to the form document —
    // never a file listing, never the raw bytes.
    let res = call(&app, req(Method::GET, &format!("/s/{token}"), "")).await;
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    assert_eq!(v["kind"], "form");
    assert_eq!(v["form"]["title"], "Family reunion RSVP");
    assert_eq!(v["form"]["questions"][0]["id"], "q_1");
    assert!(v.get("entries").is_none(), "must not list files: {v}");
}

#[tokio::test]
async fn a_frozen_form_answers_against_the_version_the_person_loaded() {
    let mount = tempfile::tempdir().unwrap();
    let path = mount.path().join("rsvp.lunaform");
    let base = FORM_DOC.replace("\"responseLimit\": \"one\", ", "");
    std::fs::write(&path, &base).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "rsvp.lunaform", crate::access::CAP_RESPOND);

    let res = call(&app, req(Method::GET, &format!("/s/{token}"), "")).await;
    assert_eq!(res.status(), StatusCode::OK);
    let loaded = body_json(res).await;
    let version = loaded["form_version"].as_str().unwrap().to_string();
    assert!(!version.is_empty());

    // The owner adds a required question after the person loaded the form.
    let changed = base.replace(
        "\"questions\": [",
        "\"questions\": [ { \"id\": \"q_new\", \"type\": \"short_text\", \"label\": \"New required\", \"required\": true },",
    );
    std::fs::write(&path, changed).unwrap();

    // The frozen version still accepts the answers the person saw.
    let body = format!(r#"{{"answers":{{"q_1":"Yes"}},"form_version":"{version}"}}"#);
    let res = call(
        &app,
        req(Method::POST, &format!("/s/{token}/respond"), &body),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK, "{:?}", body_json(res).await);

    // A tampered version token is refused, not silently replaced.
    let mut bad = version.into_bytes();
    if let Some(first) = bad.first_mut() {
        *first = if *first == b'A' { b'B' } else { b'A' };
    }
    let bad = String::from_utf8(bad).unwrap();
    let body = format!(r#"{{"answers":{{"q_1":"Yes"}},"form_version":"{bad}"}}"#);
    let res = call(
        &app,
        req(Method::POST, &format!("/s/{token}/respond"), &body),
    )
    .await;
    assert_eq!(res.status(), StatusCode::CONFLICT);

    // Without the version, the current form requires the new question.
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            r#"{"answers":{"q_1":"Yes"}}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn respond_stores_sqlite_and_edits_reuse_the_id() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), FORM_DOC).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "rsvp.lunaform", crate::access::CAP_RESPOND);

    // New answer -> appended to the sibling file. A client-supplied
    // edit_token is ignored on new submissions — Luna mints the secret.
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            r#"{"answers":{"q_1":"Yes"},"edit_token":"x"}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    let id = v["id"].as_str().unwrap().to_string();
    assert!(id.starts_with("r_"));
    let edit_token = v["edit_token"].as_str().unwrap().to_string();
    assert_ne!(edit_token, "x", "client-chosen secrets are not stored");
    assert!(edit_token.len() >= 16, "minted secrets carry entropy");

    let db = super::store::db_path_for(&mount.path().join("rsvp.lunaform")).unwrap();
    let store = super::store::FormStore::open(&db).unwrap();
    let rec = store.get(&id).unwrap().unwrap();
    // The database stores the blake3 hash of the minted secret, never raw.
    assert_eq!(
        rec.edit_hash,
        blake3::hash(edit_token.as_bytes()).to_hex().to_string()
    );
    assert_ne!(rec.edit_hash, edit_token);

    // The respondent can re-fetch their own answers with the secret.
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{token}/respond?edit_token={edit_token}"),
            "",
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    assert_eq!(v["id"], id);
    assert_eq!(v["answers"]["q_1"], "Yes");

    // An edit appends a second line with the SAME id.
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            &format!(
                r#"{{"answers":{{"q_1":"No"}},"edit_token":"{edit_token}","response_id":"{id}"}}"#
            ),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(body_json(res).await["id"], id);
    let store = super::store::FormStore::open(&db).unwrap();
    assert_eq!(store.live_count().unwrap(), 1);
    assert_eq!(store.get(&id).unwrap().unwrap().answers["q_1"], "No");

    // The wrong secret can't touch someone else's response.
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            &format!(
                r#"{{"answers":{{"q_1":"Maybe"}},"edit_token":"wrong","response_id":"{id}"}}"#
            ),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    // A view-only link can't collect answers at all.
    let view_token = insert_link(&state, "rsvp.lunaform", crate::access::CAP_VIEW);
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{view_token}/respond"),
            r#"{"answers":{"q_1":"Yes"},"edit_token":"x"}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn respond_requires_the_required_answers() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), FORM_DOC).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "rsvp.lunaform", crate::access::CAP_RESPOND);

    // q_1 is required — an empty submission is refused with 400.
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            r#"{"answers":{},"edit_token":"x"}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    let db = super::store::db_path_for(&mount.path().join("rsvp.lunaform")).unwrap();
    if db.is_file() {
        assert_eq!(
            super::store::FormStore::open(&db)
                .unwrap()
                .live_count()
                .unwrap(),
            0
        );
    }
}

#[tokio::test]
async fn respond_refuses_edits_when_the_form_disallows_them() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(
        mount.path().join("rsvp.lunaform"),
        FORM_DOC.replace("\"allowEdits\": true", "\"allowEdits\": false"),
    )
    .unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "rsvp.lunaform", crate::access::CAP_RESPOND);

    // A first answer with no edit material still goes through…
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            r#"{"answers":{"q_1":"Yes"}}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    let id = v["id"].as_str().unwrap().to_string();
    // …and no usable edit secret comes back.
    assert!(v["edit_token"].is_null(), "no edit secret returned: {v}");

    // …but anything shaped like an edit is refused outright.
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            r#"{"answers":{"q_1":"No"},"edit_token":"whatever"}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            &format!(r#"{{"answers":{{"q_1":"No"}},"response_id":"{id}"}}"#),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    // The answer lookup that powers edit mode is refused too.
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{token}/respond?edit_token=whatever"),
            "",
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    // None of the refusals touched the database — still just the one record.
    let db = super::store::db_path_for(&mount.path().join("rsvp.lunaform")).unwrap();
    assert_eq!(
        super::store::FormStore::open(&db)
            .unwrap()
            .live_count()
            .unwrap(),
        1
    );
}

#[tokio::test]
async fn respond_refuses_a_closed_form() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(
        mount.path().join("rsvp.lunaform"),
        FORM_DOC.replace("\"collecting\": true", "\"collecting\": false"),
    )
    .unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "rsvp.lunaform", crate::access::CAP_RESPOND);

    // The form document still loads (so the SPA can say it's closed)…
    let res = call(&app, req(Method::GET, &format!("/s/{token}"), "")).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        body_json(res).await["form"]["settings"]["collecting"],
        false
    );

    // …but answers are refused.
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            r#"{"answers":{"q_1":"Yes"},"edit_token":"x"}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn cap_blocks_new_answers_and_uploads_wait_until_sent() {
    let mount = tempfile::tempdir().unwrap();
    let doc = r#"{
        "version": 1,
        "title": "Potluck",
        "settings": { "collecting": true, "allowEdits": true, "maxResponses": 1 },
        "questions": [
            { "id": "q_1", "type": "choice", "label": "Coming?", "required": true,
              "config": { "options": ["Yes", "No"] } },
            { "id": "q_file", "type": "file", "label": "Photo" }
        ]
    }"#;
    std::fs::write(mount.path().join("rsvp.lunaform"), doc).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "rsvp.lunaform", crate::access::CAP_RESPOND);

    let res = send_upload(&app, &token, Some("q_file"), "r.pdf", b"%PDF-1.1\n").await;
    assert_eq!(res.status(), StatusCode::OK, "{:?}", res.status());
    let uploaded = body_json(res).await;
    let name = uploaded["name"].as_str().unwrap().to_string();
    assert!(super::upload_name_ok(&name), "{name}");
    let files = files_dir(&state, "rsvp.lunaform");
    // Unsent: waiting in the hidden folder's pending area.
    assert!(files.join(super::PENDING_DIR).join(&name).is_file());

    let body =
        format!(r#"{{"answers":{{"q_1":"Yes","q_file":"{name}"}},"edit_token":"secret-one"}}"#);
    let res = call(
        &app,
        req(Method::POST, &format!("/s/{token}/respond"), &body),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    // The presented secret is throwaway — Luna mints the real one and
    // hands it back; the amendment must carry that token.
    let submitted = body_json(res).await;
    let id = submitted["id"].as_str().unwrap().to_string();
    let secret = submitted["edit_token"].as_str().unwrap().to_string();
    // Sending claimed it: out of pending, kept with the answers.
    assert!(files.join(&name).is_file());
    assert!(!files.join(super::PENDING_DIR).join(&name).exists());

    let res = call(&app, req(Method::GET, &format!("/s/{token}"), "")).await;
    let loaded = body_json(res).await;
    assert_eq!(loaded["full"], true);
    assert_eq!(loaded["accepting"], true);

    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            r#"{"answers":{"q_1":"No"},"edit_token":"someone-else"}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    let edit = format!(
        r#"{{"answers":{{"q_1":"No","q_file":"{name}"}},"edit_token":"{secret}","response_id":"{id}"}}"#
    );
    let res = call(
        &app,
        req(Method::POST, &format!("/s/{token}/respond"), &edit),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
}

/// The form's files folder, as the routes resolve it.
fn files_dir(state: &crate::AppState, rel: &str) -> std::path::PathBuf {
    let conn = state.db.lock().unwrap();
    super::resolve_form(&conn, "photos", rel).unwrap().files
}

const FILE_FORM: &str = r#"{
    "version": 1,
    "title": "Receipts",
    "settings": { "collecting": true, "allowEdits": true },
    "questions": [
        { "id": "q_file", "type": "file", "label": "Receipt", "image": "00000000000000aa.png" }
    ]
}"#;

/// Upload one small PDF through a respond link; returns the minted name.
async fn upload_pdf(app: &axum::Router, token: &str) -> String {
    let res = send_upload(app, token, Some("q_file"), "r.pdf", b"%PDF-1.1\n").await;
    assert_eq!(res.status(), StatusCode::OK);
    body_json(res).await["name"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn files_folder_is_luna_owned_and_unsent_uploads_expire() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("receipts.lunaform"), FILE_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "receipts.lunaform", crate::access::CAP_RESPOND);
    let files = files_dir(&state, "receipts.lunaform");
    // Listings, search, Photos, zips, and the files API skip it.
    let folder = files.file_name().unwrap().to_str().unwrap();
    assert!(crate::files::is_internal_temp(folder), "{folder}");

    let old = upload_pdf(&app, &token).await;
    let stale = std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 60 * 60);
    std::fs::File::options()
        .write(true)
        .open(files.join(super::PENDING_DIR).join(&old))
        .unwrap()
        .set_modified(stale)
        .unwrap();
    // The next upload sweeps anything nobody sent within the hour.
    let fresh = upload_pdf(&app, &token).await;
    assert!(!files.join(super::PENDING_DIR).join(&old).exists());
    assert!(files.join(super::PENDING_DIR).join(&fresh).is_file());
}

#[tokio::test]
async fn answers_can_only_name_their_own_unsent_uploads() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("receipts.lunaform"), FILE_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "receipts.lunaform", crate::access::CAP_RESPOND);
    let files = files_dir(&state, "receipts.lunaform");
    std::fs::create_dir_all(&files).unwrap();
    // The question's own picture sits in the same folder.
    std::fs::write(files.join("00000000000000aa.png"), b"\x89PNG\r\n\x1a\n").unwrap();
    let send = |name: &str| {
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            &format!(r#"{{"answers":{{"q_file":"{name}"}}}}"#),
        )
    };
    let res = call(&app, send("00000000000000aa.png")).await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);

    // A sent attachment can't be claimed again by a second answer.
    let name = upload_pdf(&app, &token).await;
    let res = call(&app, send(&name)).await;
    assert_eq!(res.status(), StatusCode::OK);
    let res = call(&app, send(&name)).await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn edits_and_deletes_remove_attachments_but_keep_pictures() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("receipts.lunaform"), FILE_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "receipts.lunaform", crate::access::CAP_RESPOND);
    let files = files_dir(&state, "receipts.lunaform");

    let first = upload_pdf(&app, &token).await;
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            &format!(r#"{{"answers":{{"q_file":"{first}"}}}}"#),
        ),
    )
    .await;
    let sent = body_json(res).await;
    let id = sent["id"].as_str().unwrap().to_string();
    let secret = sent["edit_token"].as_str().unwrap().to_string();

    // Editing to a new file drops the old one.
    let second = upload_pdf(&app, &token).await;
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            &format!(
                r#"{{"answers":{{"q_file":"{second}"}},"edit_token":"{secret}","response_id":"{id}"}}"#
            ),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(!files.join(&first).exists());
    assert!(files.join(&second).is_file());

    // Deleting the response removes its file; the question picture stays.
    std::fs::write(files.join("00000000000000aa.png"), b"\x89PNG\r\n\x1a\n").unwrap();
    let form = {
        let conn = state.db.lock().unwrap();
        super::resolve_form(&conn, "photos", "receipts.lunaform").unwrap()
    };
    let _ = super::delete_response(&state, "photos", &form, Some(&id)).unwrap();
    assert!(!files.join(&second).exists());
    assert!(files.join("00000000000000aa.png").is_file());
}

const AUTO_DELETE_FORM: &str = r#"{
    "version": 1,
    "title": "Receipts",
    "settings": { "collecting": true, "allowEdits": true, "autoDeleteDays": 30 },
    "questions": [
        { "id": "q_name", "type": "short_text", "label": "Name" },
        { "id": "q_file", "type": "file", "label": "Receipt" }
    ]
}"#;

/// Seed a form with two answers from 40 days ago, one holding an attachment.
fn seed_old_answers(form: &super::FormLoc) -> &'static str {
    let old_at = crate::db::now_unix() - 40 * 86_400;
    let old_file = "00000000000000bb.pdf";
    std::fs::create_dir_all(&form.files).unwrap();
    std::fs::write(form.files.join(old_file), b"%PDF-1.1\n").unwrap();
    let mut store = super::store::FormStore::open(&form.db).unwrap();
    let mut answers = serde_json::Map::new();
    answers.insert("q_name".into(), Value::String("Old".into()));
    answers.insert("q_file".into(), Value::String(old_file.into()));
    store
        .insert("old_1", "HASH_OLD_1", old_at, &answers)
        .unwrap();
    let mut answers = serde_json::Map::new();
    answers.insert("q_name".into(), Value::String("Older".into()));
    store
        .insert("old_2", "HASH_OLD_2", old_at, &answers)
        .unwrap();
    old_file
}

/// Reading a form, listing its answers and answering it never remove
/// anything, even for a guest link that can manage the form: auto-delete is
/// destructive, so only the background sweep may do it.
#[tokio::test]
async fn auto_delete_never_runs_from_reads_or_guest_submits() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("receipts.lunaform"), AUTO_DELETE_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let respond = insert_link(&state, "receipts.lunaform", crate::access::CAP_RESPOND);
    let manage = insert_link(&state, "receipts.lunaform", crate::access::CAP_ALL);
    let form = {
        let conn = state.db.lock().unwrap();
        super::resolve_form(&conn, "photos", "receipts.lunaform").unwrap()
    };
    let old_file = seed_old_answers(&form);

    // Open the respond page, list, export and summarise as a guest manager,
    // then submit a new answer.
    for uri in [
        format!("/s/{respond}"),
        format!("/s/{manage}/responses?path=receipts.lunaform"),
        format!("/s/{manage}/summary?path=receipts.lunaform"),
        format!("/s/{manage}/export?path=receipts.lunaform"),
    ] {
        let _ = call(&app, req(Method::GET, &uri, "")).await;
    }
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{respond}/respond"),
            r#"{"answers":{"q_name":"New"}}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);

    let store = super::store::FormStore::open_read(&form.db).unwrap();
    assert!(store.get("old_1").unwrap().is_some());
    assert!(store.get("old_2").unwrap().is_some());
    assert!(form.files.join(old_file).is_file());
}

/// The background sweep removes old answers and their files, but only once
/// the form file has gone unedited for the settle time, so a half-typed
/// number never acts and nothing depends on a manager deleting something.
#[tokio::test]
async fn auto_delete_sweep_waits_for_the_form_to_settle_then_removes_answers_and_files() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("receipts.lunaform"), AUTO_DELETE_FORM).unwrap();
    let (_dir, _app, state) = test_app(mount.path());
    let form = {
        let conn = state.db.lock().unwrap();
        super::resolve_form(&conn, "photos", "receipts.lunaform").unwrap()
    };
    let old_file = seed_old_answers(&form);
    let now = std::time::SystemTime::now();
    let later = now + super::AUTO_DELETE_SETTLE + std::time::Duration::from_secs(60);

    // Just edited: the sweep leaves everything alone.
    assert_eq!(super::sweep_auto_delete(&state, now), 0);
    let store = super::store::FormStore::open_read(&form.db).unwrap();
    assert!(store.get("old_1").unwrap().is_some());
    drop(store);

    // Unedited for the settle time: the sweep removes both answers and the file.
    assert_eq!(super::sweep_auto_delete(&state, later), 2);
    let store = super::store::FormStore::open_read(&form.db).unwrap();
    assert!(store.get("old_1").unwrap().is_none());
    assert!(store.get("old_2").unwrap().is_none());
    assert!(!form.files.join(old_file).exists());
}

#[tokio::test]
async fn form_file_route_shows_pictures_to_viewers_and_attachments_to_managers() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("receipts.lunaform"), FILE_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let respond = insert_link(&state, "receipts.lunaform", crate::access::CAP_RESPOND);
    let files = files_dir(&state, "receipts.lunaform");
    std::fs::create_dir_all(&files).unwrap();
    std::fs::write(files.join("00000000000000aa.png"), b"\x89PNG\r\n\x1a\n").unwrap();
    let name = upload_pdf(&app, &respond).await;
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{respond}/respond"),
            &format!(r#"{{"answers":{{"q_file":"{name}"}}}}"#),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);

    let get = |token: &str, file: &str| {
        req(
            Method::GET,
            &format!("/s/{token}/form-file?name={file}"),
            "",
        )
    };
    let view = insert_link(&state, "receipts.lunaform", crate::access::CAP_VIEW);
    let res = call(&app, get(&view, "00000000000000aa.png")).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()["content-type"], "image/png");
    let res = call(&app, get(&view, &name)).await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    let full = insert_link(&state, "receipts.lunaform", crate::access::CAP_ALL);
    let res = call(&app, get(&full, &name)).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()["content-type"], "application/pdf");
    assert!(
        res.headers()["content-disposition"]
            .to_str()
            .unwrap()
            .starts_with("attachment")
    );
    assert_eq!(res.headers()["x-content-type-options"], "nosniff");
}

fn insert_link_full(
    state: &crate::AppState,
    path: &str,
    caps: i64,
    password_hash: &str,
    expires_at: Option<i64>,
) -> String {
    let token = Uuid::new_v4().simple().to_string();
    let conn = state.db.lock().unwrap();
    ensure_link_creator(&conn);
    crate::db::insert_access_link(
        &conn,
        &crate::db::AccessLinkRow {
            id: Uuid::new_v4().to_string(),
            token_hash: blake3::hash(token.as_bytes()).to_hex().to_string(),
            token: token.clone(),
            subject_kind: crate::access::KIND_PATH.into(),
            drive_id: "photos".into(),
            path: path.into(),
            album_id: String::new(),
            caps,
            password_hash: password_hash.into(),
            expires_at,
            created_by: "test".into(),
            created_at: 0,
        },
    )
    .unwrap();
    token
}

fn write_answers(mount: &std::path::Path) {
    let db = super::store::db_path_for(&mount.join("rsvp.lunaform")).unwrap();
    let mut store = super::store::FormStore::open(&db).unwrap();
    let mut answers = serde_json::Map::new();
    answers.insert("q_1".into(), Value::String("Yes".into()));
    store.insert("r_1", "HASHSECRET", 1, &answers).unwrap();
    answers.insert("q_1".into(), Value::String("No".into()));
    store.update("r_1", 2, &answers).unwrap();
}

async fn register_and_login(
    app: &axum::Router,
    username: &str,
    password: &str,
) -> (String, String) {
    let res = call(
        app,
        req(
            Method::POST,
            "/api/v1/auth/register",
            &format!(
                r#"{{"username":"{username}","display_name":"{username}","password":"{password}"}}"#
            ),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    login(app, username, password).await
}

async fn login(app: &axum::Router, username: &str, password: &str) -> (String, String) {
    let res = call(
        app,
        req(
            Method::POST,
            "/api/v1/auth/login",
            &format!(r#"{{"username":"{username}","password":"{password}"}}"#),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let mut session = String::new();
    let mut csrf = String::new();
    for value in res.headers().get_all(axum::http::header::SET_COOKIE) {
        let s = value.to_str().unwrap();
        let part = s.split(';').next().unwrap_or("");
        if part.starts_with("luna_session=") {
            session = part.to_string();
        } else if let Some(t) = part.strip_prefix("luna_csrf=") {
            csrf = t.to_string();
        }
    }
    (format!("{session}; luna_csrf={csrf}"), csrf)
}

fn authed_req(method: Method, uri: &str, cookie: &str) -> HttpReq<Body> {
    let mut http = HttpReq::builder()
        .method(method)
        .uri(uri)
        .header("cookie", cookie)
        .body(Body::empty())
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    http
}

fn authed_bytes(
    method: Method,
    uri: &str,
    cookie: &str,
    csrf: &str,
    bytes: Vec<u8>,
) -> HttpReq<Body> {
    let mut http = HttpReq::builder()
        .method(method)
        .uri(uri)
        .header("cookie", cookie)
        .header("x-csrf-token", csrf)
        .header("content-type", "application/vnd.sqlite3")
        .body(Body::from(bytes))
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    http
}

fn member_json(method: Method, uri: &str, cookie: &str, csrf: &str, body: &str) -> HttpReq<Body> {
    let mut http = HttpReq::builder()
        .method(method)
        .uri(uri)
        .header("cookie", cookie)
        .header("x-csrf-token", csrf)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    http
}

/// The Stripe key routes need Write (payment setup is an owner matter, so
/// even looking is refused to Read), save and report only `{ saved, mode }`,
/// and the key never appears in a response or in the form file.
#[tokio::test]
async fn payment_key_needs_write_and_is_never_echoed() {
    const KEY: &str = "rk_test_51HsecretKeyValue0123456789";
    const LIVE: &str = "rk_live_51HsecretLiveValue0123456789";
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), FORM_DOC).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let (_admin_cookie, _csrf) = register_and_login(&app, "max", "hunter22hunter1").await;
    {
        let conn = state.db.lock().unwrap();
        for (uid, name, member, path, caps) in [
            (
                "u-ann",
                "ann",
                "m-ann",
                "rsvp.lunaform",
                crate::access::CAP_ALL,
            ),
            ("u-bob", "bob", "m-bob", "", crate::access::CAP_VIEW),
        ] {
            crate::db::insert_user(&conn, uid, name, name, "unused", "member").unwrap();
            crate::db::insert_access_member(
                &conn,
                &crate::db::AccessMemberRow {
                    id: member.into(),
                    subject_kind: crate::access::KIND_PATH.into(),
                    drive_id: "photos".into(),
                    path: path.into(),
                    album_id: String::new(),
                    user_id: uid.into(),
                    caps,
                    created_by: "u".into(),
                },
            )
            .unwrap();
            let hash = crate::auth::hash_password_unchecked(&format!("{name}-password")).unwrap();
            conn.execute(
                "UPDATE users SET password_hash=?1 WHERE id=?2",
                rusqlite::params![hash, uid],
            )
            .unwrap();
        }
    }
    let (ann_cookie, ann_csrf) = login(&app, "ann", "ann-password").await;
    let (bob_cookie, bob_csrf) = login(&app, "bob", "bob-password").await;
    let uri = "/api/v1/forms/payment-key?drive_id=photos&path=rsvp.lunaform";
    let put = |key: &str| format!(r#"{{"key":"{key}"}}"#);

    // Read member: refused for every verb.
    let res = call(&app, authed_req(Method::GET, uri, &bob_cookie)).await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    let res = call(
        &app,
        member_json(Method::PUT, uri, &bob_cookie, &bob_csrf, &put(KEY)),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    let res = call(
        &app,
        member_json(Method::DELETE, uri, &bob_cookie, &bob_csrf, ""),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    // Nothing saved yet.
    let res = call(&app, authed_req(Method::GET, uri, &ann_cookie)).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        body_json(res).await,
        serde_json::json!({ "saved": false, "mode": null })
    );

    // A bad key is refused in plain words and is not echoed.
    let res = call(
        &app,
        member_json(
            Method::PUT,
            uri,
            &ann_cookie,
            &ann_csrf,
            &put("pk_test_notmine"),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    let text = body_json(res).await.to_string();
    assert!(text.contains(
        "That does not look like a Stripe key. It should start with rk_live_ or rk_test_."
    ));
    assert!(!text.contains("notmine"));

    // Save, then read back the status.
    let res = call(
        &app,
        member_json(Method::PUT, uri, &ann_cookie, &ann_csrf, &put(KEY)),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let text = body_json(res).await.to_string();
    assert!(!text.contains(KEY) && !text.contains("secretKeyValue"));
    assert_eq!(
        serde_json::from_str::<Value>(&text).unwrap(),
        serde_json::json!({ "saved": true, "mode": "test" })
    );
    let res = call(&app, authed_req(Method::GET, uri, &ann_cookie)).await;
    let text = body_json(res).await.to_string();
    assert!(!text.contains(KEY));
    assert_eq!(
        serde_json::from_str::<Value>(&text).unwrap(),
        serde_json::json!({ "saved": true, "mode": "test" })
    );

    // Replacing with a live key flips the mode.
    let res = call(
        &app,
        member_json(Method::PUT, uri, &ann_cookie, &ann_csrf, &put(LIVE)),
    )
    .await;
    assert_eq!(body_json(res).await["mode"], "live");

    // The key is not in the form file, only in the secret store.
    let form_text = std::fs::read_to_string(mount.path().join("rsvp.lunaform")).unwrap();
    assert!(!form_text.contains("rk_"));
    assert!(!form_text.contains("secretLiveValue"));

    // A Read member still cannot see it, and Write can remove it.
    let res = call(&app, authed_req(Method::GET, uri, &bob_cookie)).await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    let res = call(
        &app,
        member_json(Method::DELETE, uri, &ann_cookie, &ann_csrf, ""),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        body_json(res).await,
        serde_json::json!({ "saved": false, "mode": null })
    );
    let res = call(&app, authed_req(Method::GET, uri, &ann_cookie)).await;
    assert_eq!(body_json(res).await["saved"], false);

    // The guest side follows the same rule: a view link is refused, a full
    // link saves and reports status without echoing the key.
    let view = insert_link(&state, "rsvp.lunaform", crate::access::CAP_VIEW);
    let res = call(
        &app,
        req(Method::GET, &format!("/s/{view}/payment-key"), ""),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    let full = insert_link(&state, "rsvp.lunaform", crate::access::CAP_ALL);
    let res = call(
        &app,
        req(Method::PUT, &format!("/s/{full}/payment-key"), &put(KEY)),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(!body_json(res).await.to_string().contains(KEY));
    let res = call(
        &app,
        req(Method::GET, &format!("/s/{full}/payment-key"), ""),
    )
    .await;
    let text = body_json(res).await.to_string();
    assert!(!text.contains(KEY));
    assert_eq!(
        serde_json::from_str::<Value>(&text).unwrap(),
        serde_json::json!({ "saved": true, "mode": "test" })
    );
}

/// Collected answers are manager data: only a full (edit-capable) link
/// on the form opens them — minus the stored edit hashes — with
/// no-store/no-referrer headers. View links are refused.
#[tokio::test]
async fn guest_full_link_reads_responses_view_link_denied() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), FORM_DOC).unwrap();
    write_answers(mount.path());
    let (_dir, app, state) = test_app(mount.path());

    // A view link can open the form but never reads collected answers.
    let view = insert_link(&state, "rsvp.lunaform", crate::access::CAP_VIEW);
    let res = call(&app, req(Method::GET, &format!("/s/{view}/responses"), "")).await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    let token = insert_link(&state, "rsvp.lunaform", crate::access::CAP_ALL);
    let res = call(&app, req(Method::GET, &format!("/s/{token}/responses"), "")).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()["cache-control"], "no-store");
    assert_eq!(res.headers()["referrer-policy"], "no-referrer");
    let v = body_json(res).await;
    // Edits collapse to the latest version of each response.
    let answers = v["responses"].as_array().unwrap();
    assert_eq!(answers.len(), 1);
    assert!(answers.iter().all(|r| r.get("edit").is_none()));
    assert_eq!(answers[0]["answers"]["q_1"], "No");
    assert_eq!(answers[0]["sent_at"], 1);

    // The file list's badge asks for the count alone.
    let res = call(
        &app,
        req(Method::GET, &format!("/s/{token}/responses?count=1"), ""),
    )
    .await;
    assert_eq!(body_json(res).await, serde_json::json!({ "count": 1 }));

    // A view link can't delete; a full link can, once.
    let res = call(
        &app,
        req(Method::DELETE, &format!("/s/{view}/responses?id=r_1"), ""),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    let res = call(
        &app,
        req(Method::DELETE, &format!("/s/{token}/responses?id=r_1"), ""),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let res = call(
        &app,
        req(Method::DELETE, &format!("/s/{token}/responses?id=r_1"), ""),
    )
    .await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
    let res = call(&app, req(Method::GET, &format!("/s/{token}/responses"), "")).await;
    assert_eq!(
        body_json(res).await["responses"].as_array().unwrap().len(),
        0
    );
    write_answers(mount.path());

    // Folder links resolve the file beneath their root.
    let folder = insert_link(&state, "", crate::access::CAP_ALL);
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{folder}/responses?path=rsvp.lunaform"),
            "",
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        body_json(res).await["responses"].as_array().unwrap().len(),
        1
    );
}

/// Respond links collect answers but must never read anyone's back;
/// traversal, expired, and wrong-password links all fail.
#[tokio::test]
async fn responses_route_denies_respond_traversal_expired_and_password() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), FORM_DOC).unwrap();
    write_answers(mount.path());
    let (_dir, app, state) = test_app(mount.path());

    let respond = insert_link(&state, "rsvp.lunaform", crate::access::CAP_RESPOND);
    let res = call(
        &app,
        req(Method::GET, &format!("/s/{respond}/responses"), ""),
    )
    .await;
    assert_eq!(
        res.status(),
        StatusCode::FORBIDDEN,
        "respond can't read answers"
    );

    // Full links get past the answers cap gate — traversal and scope
    // checks must still hold.
    let folder = insert_link(&state, "", crate::access::CAP_ALL);
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{folder}/responses?path=../rsvp.lunaform"),
            "",
        ),
    )
    .await;
    assert!(res.status().is_client_error(), "traversal must fail");

    // A path that names the sibling file itself is not a form.
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{folder}/responses?path=.rsvp.lunaform.responses.sqlite"),
            "",
        ),
    )
    .await;
    assert!(res.status().is_client_error());

    let expired = insert_link_full(
        &state,
        "rsvp.lunaform",
        crate::access::CAP_ALL,
        "",
        Some(crate::db::now_unix() - 60),
    );
    let res = call(
        &app,
        req(Method::GET, &format!("/s/{expired}/responses"), ""),
    )
    .await;
    assert_eq!(res.status(), StatusCode::GONE);

    let gated = insert_link_full(
        &state,
        "rsvp.lunaform",
        crate::access::CAP_ALL,
        &crate::auth::hash_password_unchecked("right-password").unwrap(),
        None,
    );
    let res = call(&app, req(Method::GET, &format!("/s/{gated}/responses"), "")).await;
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    let mut wrong = req(Method::GET, &format!("/s/{gated}/responses"), "");
    *wrong.headers_mut() = wrong.headers().clone();
    wrong
        .headers_mut()
        .insert("x-share-password", "wrong-password".parse().unwrap());
    let res = call(&app, wrong).await;
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
}

/// A missing sibling means "no answers yet" — but a symlinked sibling is a
/// real error, and an oversized one is skipped with a notice instead of
/// pretending the form has no answers at all.
#[tokio::test]
async fn responses_missing_empty_symlink_and_oversize_notice() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), FORM_DOC).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "rsvp.lunaform", crate::access::CAP_ALL);

    let res = call(&app, req(Method::GET, &format!("/s/{token}/responses"), "")).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        body_json(res).await["responses"].as_array().unwrap().len(),
        0
    );

    let db = super::store::db_path_for(&mount.path().join("rsvp.lunaform")).unwrap();
    std::os::unix::fs::symlink("/etc/hostname", &db).unwrap();
    let res = call(&app, req(Method::GET, &format!("/s/{token}/responses"), "")).await;
    assert!(res.status().is_server_error(), "symlink answers must fail");
    std::fs::remove_file(&db).unwrap();

    std::fs::write(&db, b"this is not a sqlite database").unwrap();
    let res = call(&app, req(Method::GET, &format!("/s/{token}/responses"), "")).await;
    assert!(
        res.status().is_server_error(),
        "a corrupt answers database must fail"
    );
}

/// Read members can read answers — the list, summary, download and editor —
/// while delete/clear/save still need Write. That is the decided model.
#[tokio::test]
async fn read_member_reads_responses_and_delete_needs_write() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), FORM_DOC).unwrap();
    write_answers(mount.path());
    let (_dir, app, state) = test_app(mount.path());
    let (admin_cookie, _csrf) = register_and_login(&app, "max", "hunter22hunter1").await;

    {
        let conn = state.db.lock().unwrap();
        crate::db::insert_user(&conn, "u-ann", "ann", "Ann", "unused", "member").unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "m-ann".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: "rsvp.lunaform".into(),
                album_id: String::new(),
                user_id: "u-ann".into(),
                caps: crate::access::CAP_ALL,
                created_by: "u".into(),
            },
        )
        .unwrap();
        // View-only member with Read on the folder: can open the form and
        // read its answers, but cannot change them.
        crate::db::insert_user(&conn, "u-bob", "bob", "Bob", "unused", "member").unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "m-bob".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: String::new(),
                album_id: String::new(),
                user_id: "u-bob".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "u".into(),
            },
        )
        .unwrap();
    }
    // Give Ann and Bob real session rows by minting logins — simplest is
    // the HTTP flow, so set their passwords to something they can use.
    {
        let conn = state.db.lock().unwrap();
        for (id, pw) in [("u-ann", "ann-password"), ("u-bob", "bob-password")] {
            let hash = crate::auth::hash_password_unchecked(pw).unwrap();
            conn.execute(
                "UPDATE users SET password_hash=?1 WHERE id=?2",
                rusqlite::params![hash, id],
            )
            .unwrap();
        }
    }
    let (ann_cookie, ann_csrf) = login(&app, "ann", "ann-password").await;
    let (bob_cookie, bob_csrf) = login(&app, "bob", "bob-password").await;

    // Read member: the Responses list is readable, and the file itself is
    // readable. Deleting still needs Write.
    let res = call(
        &app,
        authed_req(
            Method::GET,
            "/api/v1/forms/responses?drive_id=photos&path=rsvp.lunaform",
            &bob_cookie,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        body_json(res).await["responses"].as_array().unwrap().len(),
        1
    );
    let res = call(
        &app,
        authed_bytes(
            Method::DELETE,
            "/api/v1/forms/responses?drive_id=photos&path=rsvp.lunaform&id=r_1",
            &bob_cookie,
            &bob_csrf,
            Vec::new(),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    let res = call(
        &app,
        authed_req(
            Method::GET,
            "/api/v1/drives/photos/files/content?path=.rsvp.lunaform.responses.sqlite",
            &bob_cookie,
        ),
    )
    .await;
    assert_eq!(
        res.status(),
        StatusCode::OK,
        "a Read member can read the answers file"
    );

    // The SQLite route is the same read path for ordinary and private forms.
    // Read can open the database; only CAP_EDIT can replace it.
    let res = call(
        &app,
        authed_req(
            Method::GET,
            "/api/v1/forms/sqlite?drive_id=photos&path=rsvp.lunaform",
            &bob_cookie,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let revision = res
        .headers()
        .get("x-form-revision")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    let bytes = axum::body::to_bytes(res.into_body(), 20 * 1024 * 1024)
        .await
        .unwrap()
        .to_vec();
    assert!(bytes.starts_with(b"SQLite format 3"));
    let save_uri =
        format!("/api/v1/forms/sqlite?drive_id=photos&path=rsvp.lunaform&revision={revision}");
    let res = call(
        &app,
        authed_bytes(
            Method::PUT,
            &save_uri,
            &bob_cookie,
            &bob_csrf,
            bytes.clone(),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    // An answer arrives while the editor holds its copy. Saving the old
    // revision must refuse rather than overwrite that answer.
    let respond = insert_link(&state, "rsvp.lunaform", crate::access::CAP_RESPOND);
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{respond}/respond"),
            r#"{"answers":{"q_1":"No"}}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let res = call(
        &app,
        authed_bytes(
            Method::PUT,
            &save_uri,
            &ann_cookie,
            &ann_csrf,
            bytes.clone(),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::CONFLICT);

    // Reloading after the conflict gives a snapshot with both answers and a
    // fresh revision; this save is accepted, and its own old revision is not.
    let res = call(
        &app,
        authed_req(
            Method::GET,
            "/api/v1/forms/sqlite?drive_id=photos&path=rsvp.lunaform",
            &ann_cookie,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let fresh_revision = res
        .headers()
        .get("x-form-revision")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    let fresh = axum::body::to_bytes(res.into_body(), 20 * 1024 * 1024)
        .await
        .unwrap()
        .to_vec();
    let fresh_uri = format!(
        "/api/v1/forms/sqlite?drive_id=photos&path=rsvp.lunaform&revision={fresh_revision}"
    );
    let res = call(
        &app,
        authed_bytes(
            Method::PUT,
            &fresh_uri,
            &ann_cookie,
            &ann_csrf,
            fresh.clone(),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let res = call(
        &app,
        authed_bytes(Method::PUT, &fresh_uri, &ann_cookie, &ann_csrf, fresh),
    )
    .await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
    let res = call(
        &app,
        authed_req(
            Method::GET,
            "/api/v1/forms/responses?drive_id=photos&path=rsvp.lunaform&count=1",
            &ann_cookie,
        ),
    )
    .await;
    assert_eq!(body_json(res).await["count"], 2);

    let res = call(
        &app,
        authed_req(
            Method::GET,
            "/api/v1/forms/responses?drive_id=photos&path=rsvp.lunaform",
            &ann_cookie,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    assert_eq!(v["responses"].as_array().unwrap().len(), 2);
    assert!(
        v["responses"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r.get("edit").is_none())
    );

    // Admin reads them too; a member with no grant is refused.
    let res = call(
        &app,
        authed_req(
            Method::GET,
            "/api/v1/forms/responses?drive_id=photos&path=rsvp.lunaform",
            &admin_cookie,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    {
        let conn = state.db.lock().unwrap();
        crate::db::delete_access_member(&conn, "m-ann").unwrap();
    }
    let res = call(
        &app,
        authed_req(
            Method::GET,
            "/api/v1/forms/responses?drive_id=photos&path=rsvp.lunaform",
            &ann_cookie,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
}

/// The summary keeps value counts for choice questions but never ships every
/// distinct free-text answer; usage reports the form's storage without
/// answers.
#[tokio::test]
async fn summary_filters_text_values_and_usage_reports_storage() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(
        mount.path().join("rsvp.lunaform"),
        r#"{
    "version": 1,
    "title": "Feedback",
    "settings": { "collecting": true, "allowEdits": true },
    "questions": [
        { "id": "q_1", "type": "choice", "label": "Coming?", "config": { "options": ["Yes", "No"] } },
        { "id": "q_2", "type": "long_text", "label": "Anything else?" }
    ]
}"#,
    )
    .unwrap();
    let (_dir, app, _state) = test_app(mount.path());
    let db = super::store::db_path_for(&mount.path().join("rsvp.lunaform")).unwrap();
    let mut store = super::store::FormStore::open(&db).unwrap();
    for (i, (choice, note)) in [("Yes", "first note"), ("No", "second note")]
        .into_iter()
        .enumerate()
    {
        let mut answers = serde_json::Map::new();
        answers.insert("q_1".into(), Value::String(choice.into()));
        answers.insert("q_2".into(), Value::String(note.into()));
        store
            .insert(&format!("r_{i}"), "h", i as i64, &answers)
            .unwrap();
    }
    drop(store);
    let (cookie, _csrf) = register_and_login(&app, "max", "hunter22hunter1").await;

    let res = call(
        &app,
        authed_req(
            Method::GET,
            "/api/v1/forms/summary?drive_id=photos&path=rsvp.lunaform",
            &cookie,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let body = body_json(res).await;
    assert_eq!(body["total"], 2);
    let questions = body["questions"].as_array().unwrap();
    let choice = questions.iter().find(|q| q["id"] == "q_1").unwrap();
    assert_eq!(choice["answered"], 2);
    assert_eq!(choice["values"].as_array().unwrap().len(), 2);
    let text = questions.iter().find(|q| q["id"] == "q_2").unwrap();
    assert_eq!(text["answered"], 2);
    assert_eq!(text["values"].as_array().unwrap().len(), 0);

    let res = call(
        &app,
        authed_req(
            Method::GET,
            "/api/v1/forms/usage?drive_id=photos&path=rsvp.lunaform",
            &cookie,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let usage = body_json(res).await;
    assert!(usage["used_bytes"].as_u64().unwrap() > 0);
    assert!(usage["quota_bytes"].as_u64().unwrap() > 0);
}

/// The owner can reset a form: every answer and respondent attachment goes,
/// the revision moves, and the count drops to zero.
#[tokio::test]
async fn owner_can_clear_all_answers() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), FORM_DOC).unwrap();
    write_answers(mount.path());
    let (_dir, app, state) = test_app(mount.path());
    let (cookie, csrf) = register_and_login(&app, "max", "hunter22hunter1").await;

    let res = call(
        &app,
        authed_bytes(
            Method::DELETE,
            "/api/v1/forms/responses?drive_id=photos&path=rsvp.lunaform&clear=1",
            &cookie,
            &csrf,
            Vec::new(),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let res = call(
        &app,
        authed_req(
            Method::GET,
            "/api/v1/forms/responses?drive_id=photos&path=rsvp.lunaform&count=1",
            &cookie,
        ),
    )
    .await;
    assert_eq!(body_json(res).await["count"], 0);
    let db = super::store::db_path_for(&mount.path().join("rsvp.lunaform")).unwrap();
    assert_eq!(
        super::store::FormStore::open(&db)
            .unwrap()
            .live_count()
            .unwrap(),
        0
    );
    let _ = state;
}

/// Answers are paged in SQLite: each request carries a bounded page and the
/// total, so the browser never has to receive the whole store.
#[tokio::test]
async fn responses_are_paged_and_counted() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), FORM_DOC).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let db = super::store::db_path_for(&mount.path().join("rsvp.lunaform")).unwrap();
    let mut store = super::store::FormStore::open(&db).unwrap();
    let mut answers = serde_json::Map::new();
    answers.insert("q_1".into(), Value::String("Yes".into()));
    for i in 0..250 {
        store
            .insert(&format!("r_{i:03}"), "h", i, &answers)
            .unwrap();
    }
    let full = insert_link(&state, "rsvp.lunaform", crate::access::CAP_ALL);

    let res = call(
        &app,
        req(Method::GET, &format!("/s/{full}/responses?limit=100"), ""),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    assert_eq!(v["responses"].as_array().unwrap().len(), 100);
    assert_eq!(v["total"], 250);
    assert_eq!(v["next_offset"], 100);
    assert_eq!(v["responses"][0]["id"], "r_000");

    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{full}/responses?offset=200&limit=100"),
            "",
        ),
    )
    .await;
    let v = body_json(res).await;
    assert_eq!(v["responses"].as_array().unwrap().len(), 50);
    assert!(v["next_offset"].is_null());

    let res = call(
        &app,
        req(Method::GET, &format!("/s/{full}/responses?count=1"), ""),
    )
    .await;
    assert_eq!(body_json(res).await["count"], 250);
}

/// `maxResponses` counts live SQLite rows; the cap check and insert share
/// the same per-form lock.
#[tokio::test]
async fn max_responses_counts_live_rows() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(
        mount.path().join("rsvp.lunaform"),
        r#"{
    "version": 1,
    "title": "Potluck",
    "settings": { "collecting": true, "allowEdits": true, "maxResponses": 2 },
    "questions": [
        { "id": "q_1", "type": "short_text", "label": "Name", "required": true }
    ]
}"#,
    )
    .unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let db = super::store::db_path_for(&mount.path().join("rsvp.lunaform")).unwrap();
    let mut store = super::store::FormStore::open(&db).unwrap();
    let mut answers = serde_json::Map::new();
    answers.insert("q_1".into(), Value::String("Ann".into()));
    store.insert("r_1", "h1", 1, &answers).unwrap();
    answers.insert("q_1".into(), Value::String("Bob".into()));
    store.insert("r_2", "h2", 2, &answers).unwrap();
    let token = insert_link(&state, "rsvp.lunaform", crate::access::CAP_RESPOND);

    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            r#"{"answers":{"q_1":"Cara"}}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        body_json(res).await["error"],
        "This form has all the answers it can take."
    );

    let full = insert_link(&state, "rsvp.lunaform", crate::access::CAP_ALL);
    let res = call(
        &app,
        req(Method::GET, &format!("/s/{full}/responses?count=1"), ""),
    )
    .await;
    assert_eq!(body_json(res).await["count"], 2);
}

/// One text answer is capped, a form's smaller `maxLength` is honoured, and
/// the refusal names the question. A real essay still goes through.
#[tokio::test]
async fn oversized_answers_are_refused_with_the_question_named() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(
        mount.path().join("rsvp.lunaform"),
        r#"{
    "version": 1,
    "title": "Stories",
    "settings": { "collecting": true, "allowEdits": true },
    "questions": [
        { "id": "q_story", "type": "long_text", "label": "Your story" },
        { "id": "q_nick", "type": "short_text", "label": "Nickname",
          "config": { "maxLength": 5 } }
    ]
}"#,
    )
    .unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "rsvp.lunaform", crate::access::CAP_RESPOND);

    let huge = serde_json::json!({
        "answers": { "q_story": "x".repeat(super::MAX_ANSWER_TEXT_BYTES + 1) }
    })
    .to_string();
    let res = call(
        &app,
        req(Method::POST, &format!("/s/{token}/respond"), &huge),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    let v = body_json(res).await;
    assert!(
        v["error"].as_str().unwrap().contains("Your story"),
        "the refusal names the question: {v}"
    );
    let db = super::store::db_path_for(&mount.path().join("rsvp.lunaform")).unwrap();
    if db.is_file() {
        assert_eq!(
            super::store::FormStore::open(&db)
                .unwrap()
                .live_count()
                .unwrap(),
            0
        );
    }

    // The form's own smaller limit wins and is named too.
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            r#"{"answers":{"q_nick":"abcdef"}}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    let v = body_json(res).await;
    assert!(v["error"].as_str().unwrap().contains("Nickname"), "{v}");

    // A real essay is well under the cap.
    let essay = "It was a long day. ".repeat(500);
    let body = serde_json::json!({ "answers": { "q_story": essay } }).to_string();
    let res = call(
        &app,
        req(Method::POST, &format!("/s/{token}/respond"), &body),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let db = super::store::db_path_for(&mount.path().join("rsvp.lunaform")).unwrap();
    let store = super::store::FormStore::open(&db).unwrap();
    assert_eq!(store.live_count().unwrap(), 1, "the essay was stored");

    // Many answers that each pass still have to fit the payload cap.
    let questions: Vec<Value> = (0..5)
        .map(|i| {
            serde_json::json!({
                "id": format!("q_{i}"),
                "type": "long_text",
                "label": format!("Essay {i}")
            })
        })
        .collect();
    let doc = serde_json::json!({
        "version": 1,
        "title": "Essays",
        "settings": { "collecting": true, "allowEdits": true },
        "questions": questions
    });
    std::fs::write(mount.path().join("essays.lunaform"), doc.to_string()).unwrap();
    let essays = insert_link(&state, "essays.lunaform", crate::access::CAP_RESPOND);
    let mut answers = serde_json::Map::new();
    for i in 0..5 {
        answers.insert(format!("q_{i}"), Value::String("y".repeat(30 * 1024)));
    }
    let body = serde_json::json!({ "answers": answers }).to_string();
    let res = call(
        &app,
        req(Method::POST, &format!("/s/{essays}/respond"), &body),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    let v = body_json(res).await;
    assert!(
        v["error"].as_str().unwrap().contains("too long to save"),
        "{v}"
    );
}

#[tokio::test]
async fn share_page_carries_the_stripe_and_video_policy() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), FORM_DOC).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "rsvp.lunaform", crate::access::CAP_RESPOND);

    // The page a respondent opens in a browser is served by the same route
    // the JSON lookup uses; its policy must allow the payment widget.
    let mut page = HttpReq::builder()
        .method(Method::GET)
        .uri(format!("/s/{token}"))
        .header("accept", "text/html")
        .body(Body::empty())
        .unwrap();
    page.extensions_mut().insert(ConnectInfo(CLIENT));
    let res = call(&app, page).await;
    assert_eq!(res.status(), StatusCode::OK);
    let csp = res.headers()["content-security-policy"].to_str().unwrap();
    assert!(
        csp.contains("script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://js.stripe.com")
    );
    assert!(csp.contains("https://hooks.stripe.com"));
    assert!(csp.contains("https://www.youtube-nocookie.com"));
    assert!(csp.contains("https://player.vimeo.com"));
}

const NUMBERED_DOC: &str = r#"{
    "version": 2,
    "title": "Tickets",
    "settings": { "collecting": true, "allowEdits": true },
    "questions": [
        { "id": "q_1", "type": "short_text", "label": "Name" },
        { "id": "q_2", "type": "auto_id", "label": "Ticket" },
        { "id": "q_3", "type": "uuid", "label": "Code" }
    ]
}"#;

/// Asserts `text` is a version 4, RFC 4122 UUID in lowercase 8-4-4-4-12 hex.
fn assert_v4_uuid(text: &str) {
    let parts: Vec<&str> = text.split('-').collect();
    let lengths: Vec<usize> = parts.iter().map(|p| p.len()).collect();
    assert_eq!(lengths, vec![8, 4, 4, 4, 12], "shape of {text}");
    assert!(
        text.chars()
            .all(|c| c == '-' || c.is_ascii_digit() || ('a'..='f').contains(&c)),
        "lowercase hex in {text}"
    );
    assert_eq!(&parts[2][0..1], "4", "version nibble in {text}");
    assert!(
        matches!(&parts[3][0..1], "8" | "9" | "a" | "b"),
        "variant bits in {text}"
    );
}

#[tokio::test]
async fn numbered_and_id_questions_are_filled_by_luna_and_survive_edits() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("tickets.lunaform"), NUMBERED_DOC).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let respond = insert_link(&state, "tickets.lunaform", crate::access::CAP_RESPOND);

    // A respondent cannot pick their own number or ID.
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{respond}/respond"),
            r#"{"answers":{"q_1":"Ada","q_2":999,"q_3":"mine"}}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let first = body_json(res).await;
    assert_eq!(first["generated"]["q_2"], 1);
    assert_ne!(first["generated"]["q_3"], "mine");
    assert_v4_uuid(first["generated"]["q_3"].as_str().unwrap());

    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{respond}/respond"),
            r#"{"answers":{"q_1":"Grace"}}"#,
        ),
    )
    .await;
    let second = body_json(res).await;
    assert_eq!(second["generated"]["q_2"], 2);
    assert_v4_uuid(second["generated"]["q_3"].as_str().unwrap());
    // Each new response gets its own ID, never the one before it.
    assert_ne!(first["generated"]["q_3"], second["generated"]["q_3"]);

    // An edit keeps the number and the ID it was given.
    let edit_token = first["edit_token"].as_str().unwrap();
    let id = first["id"].as_str().unwrap();
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{respond}/respond"),
            &format!(
                r#"{{"answers":{{"q_1":"Ada L"}},"edit_token":"{edit_token}","response_id":"{id}"}}"#
            ),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let edited = body_json(res).await;
    assert_eq!(edited["generated"]["q_2"], 1);
    assert_eq!(edited["generated"]["q_3"], first["generated"]["q_3"]);

    // Deleting a response never lowers the counter.
    let manage = insert_link(&state, "tickets.lunaform", crate::access::CAP_ALL);
    let res = call(
        &app,
        req(
            Method::DELETE,
            &format!("/s/{manage}/responses?id={id}"),
            "",
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{respond}/respond"),
            r#"{"answers":{"q_1":"Hedy"}}"#,
        ),
    )
    .await;
    assert_eq!(body_json(res).await["generated"]["q_2"], 3);
}

#[tokio::test]
async fn answers_can_be_filtered_exported_and_deleted_in_bulk() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), FORM_DOC).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let respond = insert_link(&state, "rsvp.lunaform", crate::access::CAP_RESPOND);
    let manage = insert_link(&state, "rsvp.lunaform", crate::access::CAP_ALL);
    let mut ids = Vec::new();
    for answer in ["Yes", "No", "Yes"] {
        let res = call(
            &app,
            req(
                Method::POST,
                &format!("/s/{respond}/respond"),
                &format!(r#"{{"answers":{{"q_1":"{answer}"}}}}"#),
            ),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        ids.push(body_json(res).await["id"].as_str().unwrap().to_string());
    }

    // The filter splits on its first two colons; the list counts matches only.
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{manage}/responses?filter=q_1%3Aequals%3Ayes"),
            "",
        ),
    )
    .await;
    let v = body_json(res).await;
    assert_eq!(v["total"], 2);
    assert_eq!(v["responses"].as_array().unwrap().len(), 2);

    // Search text and a column filter combine; `total` follows the matches
    // and `unfiltered_total` keeps the whole count.
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{manage}/responses?q=ye&filter=q_1%3Acontains%3Ays"),
            "",
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    assert_eq!(v["total"], 0);
    assert_eq!(v["unfiltered_total"], 3);
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{manage}/responses?q=ye&filter=q_1%3Acontains%3AYe"),
            "",
        ),
    )
    .await;
    let v = body_json(res).await;
    assert_eq!(v["total"], 2);
    assert_eq!(v["unfiltered_total"], 3);
    assert_eq!(v["responses"].as_array().unwrap().len(), 2);

    // Unix-second bounds narrow by sent time.
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{manage}/responses?from=99999999999"),
            "",
        ),
    )
    .await;
    let v = body_json(res).await;
    assert_eq!(v["total"], 0);
    assert_eq!(v["unfiltered_total"], 3);
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{manage}/responses?from=0&to=99999999999"),
            "",
        ),
    )
    .await;
    assert_eq!(body_json(res).await["total"], 3);

    // A malformed filter or date is a 400, not an ignored parameter.
    for bad in ["filter=nocolons", "filter=%3Aequals%3Ax", "from=yesterday"] {
        let res = call(
            &app,
            req(Method::GET, &format!("/s/{manage}/responses?{bad}"), ""),
        )
        .await;
        assert_eq!(res.status(), StatusCode::BAD_REQUEST, "{bad}");
        assert_eq!(
            body_json(res).await["error"],
            "Check the filter and try again."
        );
    }
    let many = (0..11)
        .map(|_| "filter=q_1%3Acontains%3Ay")
        .collect::<Vec<_>>()
        .join("&");
    let res = call(
        &app,
        req(Method::GET, &format!("/s/{manage}/responses?{many}"), ""),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);

    // The export holds the same rows as the list.
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{manage}/export?filter=q_1%3Aequals%3Ano&format=csv"),
            "",
        ),
    )
    .await;
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let csv = String::from_utf8(bytes.to_vec()).unwrap();
    assert_eq!(csv.lines().count(), 2, "{csv}");
    assert!(csv.contains(",No"), "{csv}");

    // JSONL honors the same filter instead of exporting every response.
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{manage}/export?filter=q_1%3Aequals%3Ano&format=jsonl"),
            "",
        ),
    )
    .await;
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let jsonl = String::from_utf8(bytes.to_vec()).unwrap();
    assert_eq!(jsonl.lines().count(), 1, "{jsonl}");
    assert!(jsonl.contains("No"), "{jsonl}");

    let res = call(
        &app,
        req(Method::GET, &format!("/s/{manage}/export?format=xlsx"), ""),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(
        res.headers()["content-type"]
            .to_str()
            .unwrap()
            .contains("spreadsheetml")
    );
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    assert_eq!(&bytes[0..2], b"PK");

    // The spreadsheet honors the same filter and dates as the CSV, and is
    // sent as a download.
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{manage}/export?filter=q_1%3Aequals%3Ano&format=xlsx"),
            "",
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(
        res.headers()["content-type"]
            .to_str()
            .unwrap()
            .contains("spreadsheetml")
    );
    assert_eq!(
        res.headers()["content-disposition"],
        "attachment; filename=\"rsvp-responses.xlsx\""
    );
    let filtered = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    assert_eq!(&filtered[0..2], b"PK");
    assert_ne!(filtered, bytes, "the filter should change the sheet");
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{manage}/export?from=99999999999&format=xlsx"),
            "",
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let empty = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    assert!(
        empty.len() < bytes.len(),
        "no rows should make a smaller sheet"
    );
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{manage}/export?filter=nocolons&format=xlsx"),
            "",
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);

    // A respond link cannot bulk delete; a manage link can, and a stale id
    // in the selection does not stop the rest.
    let body = serde_json::json!({ "path": "", "ids": [ids[0], ids[1], "r_gone"] }).to_string();
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{respond}/responses/delete"),
            &body,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{manage}/responses/delete"),
            &body,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(body_json(res).await["deleted"], 2);
    let res = call(
        &app,
        req(Method::GET, &format!("/s/{manage}/responses?count=1"), ""),
    )
    .await;
    assert_eq!(body_json(res).await, serde_json::json!({ "count": 1 }));
}

/// A member POST with the session cookie and CSRF header, carrying JSON.
fn member_post(uri: &str, cookie: &str, csrf: &str, body: &str) -> HttpReq<Body> {
    let mut http = HttpReq::builder()
        .method(Method::POST)
        .uri(uri)
        .header("cookie", cookie)
        .header("x-csrf-token", csrf)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    http
}

/// `POST /api/v1/forms/responses/delete` needs CAP_EDIT, removes the chosen
/// answers with their files, keeps every other answer's file, and refuses
/// more than 500 ids before touching anything.
#[tokio::test]
async fn bulk_delete_needs_edit_and_removes_only_the_chosen_attachments() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("receipts.lunaform"), FILE_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let respond = insert_link(&state, "receipts.lunaform", crate::access::CAP_RESPOND);
    let files = files_dir(&state, "receipts.lunaform");

    // Four answers, each with its own file. The last one is not deleted.
    let mut ids = Vec::new();
    let mut names = Vec::new();
    for _ in 0..4 {
        let name = upload_pdf(&app, &respond).await;
        let res = call(
            &app,
            req(
                Method::POST,
                &format!("/s/{respond}/respond"),
                &format!(r#"{{"answers":{{"q_file":"{name}"}}}}"#),
            ),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        ids.push(body_json(res).await["id"].as_str().unwrap().to_string());
        names.push(name);
    }
    for name in &names {
        assert!(files.join(name).is_file(), "{name}");
    }

    // Two members: Ann can edit the folder, Bob can only read it. The share
    // link above already created the first account, so both are added
    // straight to the database rather than through sign-up.
    {
        let conn = state.db.lock().unwrap();
        crate::db::insert_user(&conn, "u-ann", "ann", "Ann", "unused", "member").unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "m-ann".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: String::new(),
                album_id: String::new(),
                user_id: "u-ann".into(),
                caps: crate::access::CAP_ALL,
                created_by: "u".into(),
            },
        )
        .unwrap();
        crate::db::insert_user(&conn, "u-bob", "bob", "Bob", "unused", "member").unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "m-bob".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "photos".into(),
                path: String::new(),
                album_id: String::new(),
                user_id: "u-bob".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "u".into(),
            },
        )
        .unwrap();
        for (id, pw) in [("u-ann", "ann-password"), ("u-bob", "bob-password")] {
            let hash = crate::auth::hash_password_unchecked(pw).unwrap();
            conn.execute(
                "UPDATE users SET password_hash=?1 WHERE id=?2",
                rusqlite::params![hash, id],
            )
            .unwrap();
        }
    }
    let (ann_cookie, ann_csrf) = login(&app, "ann", "ann-password").await;
    let (bob_cookie, bob_csrf) = login(&app, "bob", "bob-password").await;

    let chosen = serde_json::json!({
        "drive_id": "photos",
        "path": "receipts.lunaform",
        "ids": [ids[0], ids[1], ids[2]],
    })
    .to_string();
    let uri = "/api/v1/forms/responses/delete";

    // Read-only access is refused, and nothing is removed.
    let res = call(&app, member_post(uri, &bob_cookie, &bob_csrf, &chosen)).await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    for name in &names {
        assert!(files.join(name).is_file(), "{name}");
    }

    // Edit access deletes the three answers and their files only.
    let res = call(&app, member_post(uri, &ann_cookie, &ann_csrf, &chosen)).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(body_json(res).await["deleted"], 3);
    for name in &names[..3] {
        assert!(!files.join(name).exists(), "{name}");
    }
    assert!(files.join(&names[3]).is_file());
    let res = call(
        &app,
        authed_req(
            Method::GET,
            "/api/v1/forms/responses?drive_id=photos&path=receipts.lunaform&count=1",
            &ann_cookie,
        ),
    )
    .await;
    assert_eq!(body_json(res).await, serde_json::json!({ "count": 1 }));

    // Over the cap is refused before any answer is looked at.
    let too_many: Vec<String> = (0..501).map(|n| format!("r_{n}")).collect();
    let body = serde_json::json!({
        "drive_id": "photos",
        "path": "receipts.lunaform",
        "ids": too_many,
    })
    .to_string();
    let res = call(&app, member_post(uri, &ann_cookie, &ann_csrf, &body)).await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["error"],
        "Pick up to 500 answers at a time."
    );
}

#[tokio::test]
async fn export_columns_leave_out_layout_items() {
    // A heading and a section break take no answer, so only the short text
    // question may become a column in the CSV export.
    const LAYOUT_DOC: &str = r#"{
        "version": 1,
        "title": "Layout export",
        "settings": { "collecting": true, "allowEdits": true, "responseLimit": "one" },
        "questions": [
            { "id": "h_1", "type": "heading", "label": "About you" },
            { "id": "s_1", "type": "section", "label": "Details" },
            { "id": "q_1", "type": "short_text", "label": "Name", "required": true }
        ]
    }"#;
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("layout.lunaform"), LAYOUT_DOC).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let respond = insert_link(&state, "layout.lunaform", crate::access::CAP_RESPOND);
    let manage = insert_link(&state, "layout.lunaform", crate::access::CAP_ALL);

    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{respond}/respond"),
            r#"{"answers":{"q_1":"Ada"}}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);

    let res = call(
        &app,
        req(Method::GET, &format!("/s/{manage}/export?format=csv"), ""),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let csv = String::from_utf8(bytes.to_vec()).unwrap();
    let header = csv.lines().next().unwrap();
    // The header holds the row identity columns, then only the input label.
    assert_eq!(header, "id,sent_at,Name", "{csv}");
    assert!(!csv.contains("About you"), "{csv}");
    assert!(!csv.contains("Details"), "{csv}");
    assert_eq!(csv.lines().count(), 2, "{csv}");
}

#[tokio::test]
async fn a_required_single_checkbox_and_switch_must_be_on() {
    // `false` is a boolean, so it passes the shape check, but "required" on a
    // terms box means ticked. A direct POST must not get around it.
    const AGREE_DOC: &str = r#"{
        "version": 1,
        "title": "Terms",
        "settings": { "collecting": true, "allowEdits": true, "responseLimit": "one" },
        "questions": [
            { "id": "q_1", "type": "agree", "label": "I agree to the terms", "required": true },
            { "id": "q_2", "type": "toggle", "label": "Send me news", "required": true }
        ]
    }"#;
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("terms.lunaform"), AGREE_DOC).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let respond = insert_link(&state, "terms.lunaform", crate::access::CAP_RESPOND);

    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{respond}/respond"),
            r#"{"answers":{"q_1":false,"q_2":false}}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert!(
        body_json(res).await["error"]
            .as_str()
            .unwrap()
            .contains("I agree to the terms")
    );

    // A required switch must be on too.
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{respond}/respond"),
            r#"{"answers":{"q_1":true,"q_2":false}}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{respond}/respond"),
            r#"{"answers":{"q_1":true,"q_2":true}}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
}

#[tokio::test]
async fn summary_keeps_values_for_checkbox_switch_and_rating_questions() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(
        mount.path().join("mix.lunaform"),
        r#"{
    "version": 1,
    "title": "Mix",
    "settings": { "collecting": true, "allowEdits": true },
    "questions": [
        { "id": "q_1", "type": "agree", "label": "Agree?" },
        { "id": "q_2", "type": "rating", "label": "Stars" },
        { "id": "q_3", "type": "phone", "label": "Phone" }
    ]
}"#,
    )
    .unwrap();
    let (_dir, app, _state) = test_app(mount.path());
    let db = super::store::db_path_for(&mount.path().join("mix.lunaform")).unwrap();
    let mut store = super::store::FormStore::open(&db).unwrap();
    for (i, stars) in [4, 5].into_iter().enumerate() {
        let mut answers = serde_json::Map::new();
        answers.insert("q_1".into(), Value::Bool(true));
        answers.insert("q_2".into(), Value::from(stars));
        answers.insert("q_3".into(), Value::String("555 010 9999".into()));
        store
            .insert(&format!("r_{i}"), "h", i as i64, &answers)
            .unwrap();
    }
    drop(store);
    let (cookie, _csrf) = register_and_login(&app, "max", "hunter22hunter1").await;
    let res = call(
        &app,
        authed_req(
            Method::GET,
            "/api/v1/forms/summary?drive_id=photos&path=mix.lunaform",
            &cookie,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let body = body_json(res).await;
    let questions = body["questions"].as_array().unwrap();
    let by = |id: &str| questions.iter().find(|q| q["id"] == id).unwrap();
    assert_eq!(by("q_1")["values"].as_array().unwrap().len(), 1);
    assert_eq!(by("q_1")["values"][0]["value"], Value::Bool(true));
    assert_eq!(by("q_2")["values"].as_array().unwrap().len(), 2);
    assert_eq!(by("q_3")["values"].as_array().unwrap().len(), 0);
}

const SHAPES_SUMMARY_FORM: &str = r#"{
    "version": 1,
    "title": "Shapes",
    "settings": { "collecting": true, "allowEdits": true },
    "questions": [
        { "id": "q_stars", "type": "rating", "label": "Stars", "config": { "max": 5 } },
        { "id": "q_grid", "type": "matrix", "label": "Pets", "config": { "rows": ["Cats", "Dogs"], "columns": ["Yes", "No"] } },
        { "id": "q_order", "type": "ranking", "label": "Order", "config": { "options": ["a", "b"] } }
    ]
}"#;

#[tokio::test]
async fn summary_folds_matrix_and_ranking_into_totals() {
    // A matrix and a ranking never ship one value per distinct answer; the
    // server folds them into per-cell counts and per-option position totals.
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("shapes.lunaform"), SHAPES_SUMMARY_FORM).unwrap();
    let (_dir, app, _state) = test_app(mount.path());
    let db = super::store::db_path_for(&mount.path().join("shapes.lunaform")).unwrap();
    let mut store = super::store::FormStore::open(&db).unwrap();
    let rows = [
        (
            4,
            serde_json::json!({ "Cats": "Yes", "Dogs": "No" }),
            serde_json::json!(["a", "b"]),
        ),
        (
            4,
            serde_json::json!({ "Cats": "Yes", "Dogs": "No" }),
            serde_json::json!(["b", "a"]),
        ),
        (
            5,
            serde_json::json!({ "Cats": "No", "Dogs": "No" }),
            serde_json::json!(["a", "b"]),
        ),
    ];
    for (i, (stars, grid, order)) in rows.into_iter().enumerate() {
        let mut answers = serde_json::Map::new();
        answers.insert("q_stars".into(), Value::from(stars));
        answers.insert("q_grid".into(), grid);
        answers.insert("q_order".into(), order);
        store
            .insert(&format!("r_{i}"), "h", i as i64, &answers)
            .unwrap();
    }
    drop(store);
    let (cookie, _csrf) = register_and_login(&app, "max", "hunter22hunter1").await;
    let res = call(
        &app,
        authed_req(
            Method::GET,
            "/api/v1/forms/summary?drive_id=photos&path=shapes.lunaform",
            &cookie,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let body = body_json(res).await;
    let questions = body["questions"].as_array().unwrap();
    let by = |id: &str| questions.iter().find(|q| q["id"] == id).unwrap();

    assert_eq!(by("q_stars")["answered"], 3);
    assert_eq!(
        by("q_stars")["values"],
        serde_json::json!([{ "value": 4, "count": 2 }, { "value": 5, "count": 1 }])
    );
    assert_eq!(by("q_grid")["answered"], 3);
    assert_eq!(by("q_grid")["values"], serde_json::json!([]));
    assert_eq!(
        by("q_grid")["matrix"],
        serde_json::json!({
            "rows": ["Cats", "Dogs"],
            "columns": ["Yes", "No"],
            "counts": [[2, 1], [0, 3]]
        })
    );
    assert_eq!(by("q_order")["answered"], 3);
    assert_eq!(by("q_order")["values"], serde_json::json!([]));
    // a was first twice and second once (total 4); b the reverse (total 5).
    assert_eq!(
        by("q_order")["ranking"],
        serde_json::json!({ "rows": [
            { "label": "a", "total": 4, "count": 3 },
            { "label": "b", "total": 5, "count": 3 }
        ] })
    );
}

const SHAPES_EXPORT_FORM: &str = r#"{
    "version": 1,
    "title": "Shapes export",
    "settings": { "collecting": true, "allowEdits": true },
    "questions": [
        { "id": "q_on", "type": "toggle", "label": "Subscribed" },
        { "id": "q_grid", "type": "matrix", "label": "Pets", "config": { "rows": ["Cats", "Dogs"], "columns": ["Yes", "No"] } },
        { "id": "q_dates", "type": "date_range", "label": "Stay" },
        { "id": "q_order", "type": "ranking", "label": "Order", "config": { "options": ["a", "b"] } },
        { "id": "q_pick", "type": "multi_choice", "label": "Colors", "config": { "options": ["red", "blue"] } },
        { "id": "q_pw", "type": "password", "label": "Secret" }
    ]
}"#;

#[tokio::test]
async fn csv_export_flattens_object_list_and_boolean_answers() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(
        mount.path().join("shapes-export.lunaform"),
        SHAPES_EXPORT_FORM,
    )
    .unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let manage = insert_link(&state, "shapes-export.lunaform", crate::access::CAP_ALL);
    let db = super::store::db_path_for(&mount.path().join("shapes-export.lunaform")).unwrap();
    let mut store = super::store::FormStore::open(&db).unwrap();
    let mut first = serde_json::Map::new();
    first.insert("q_on".into(), Value::Bool(true));
    first.insert(
        "q_grid".into(),
        serde_json::json!({ "Cats": "Yes", "Dogs": "No" }),
    );
    first.insert(
        "q_dates".into(),
        serde_json::json!({ "start": "2026-01-01", "end": "2026-01-03" }),
    );
    first.insert("q_order".into(), serde_json::json!(["b", "a"]));
    first.insert("q_pick".into(), serde_json::json!(["red", "blue"]));
    first.insert("q_pw".into(), Value::String("hunter22".into()));
    store.insert("r_0", "h", 1, &first).unwrap();
    let mut second = serde_json::Map::new();
    second.insert("q_on".into(), Value::Bool(false));
    second.insert(
        "q_grid".into(),
        serde_json::json!({ "Cats": "No", "Dogs": "No" }),
    );
    second.insert(
        "q_dates".into(),
        serde_json::json!({ "start": "2026-02-01", "end": "2026-02-02" }),
    );
    second.insert("q_order".into(), serde_json::json!(["a", "b"]));
    second.insert("q_pick".into(), serde_json::json!(["blue"]));
    second.insert("q_pw".into(), Value::String("s3cret".into()));
    store.insert("r_1", "h", 2, &second).unwrap();
    drop(store);

    let res = call(
        &app,
        req(Method::GET, &format!("/s/{manage}/export?format=csv"), ""),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let csv = String::from_utf8(bytes.to_vec()).unwrap();
    let header = csv.lines().next().unwrap();
    assert_eq!(
        header, "id,sent_at,Subscribed,Pets,Stay,Order,Colors,Secret",
        "{csv}"
    );
    // Booleans read Yes or No; the matrix is one "Row: Column" line per row.
    assert!(csv.contains(",Yes,\"Cats: Yes\nDogs: No\","), "{csv}");
    assert!(csv.contains(",No,\"Cats: No\nDogs: No\","), "{csv}");
    // A date range reads "start to end"; a ranking and a list go one item per line.
    assert!(csv.contains(",2026-01-01 to 2026-01-03,"), "{csv}");
    assert!(csv.contains(",2026-02-01 to 2026-02-02,"), "{csv}");
    assert!(csv.contains("\"1. b\n2. a\""), "{csv}");
    assert!(csv.contains("\"1. a\n2. b\""), "{csv}");
    assert!(csv.contains("\"red\nblue\""), "{csv}");
    // A password is written exactly as stored.
    assert!(csv.contains(",hunter22\r\n"), "{csv}");
    assert!(csv.contains(",s3cret\r\n"), "{csv}");
    // No raw JSON leaks into a cell.
    assert!(!csv.contains('{'), "{csv}");
    assert!(!csv.contains("true"), "{csv}");
    assert!(!csv.contains("[\""), "{csv}");
}

#[test]
fn csv_value_matches_the_web_format_answer() {
    // Each case pins the cell `formatAnswer` in questionTypes.js writes for the
    // same answer with a line break as the separator.
    let cell = |question: Value, value: Value| super::csv_value(&question, Some(&value));
    let ranking = serde_json::json!({ "type": "ranking" });
    assert_eq!(cell(ranking, serde_json::json!(["B", "A"])), "1. B\n2. A");
    let yes_no = serde_json::json!({ "type": "yes_no" });
    assert_eq!(cell(yes_no.clone(), serde_json::json!("yes")), "Yes");
    assert_eq!(cell(yes_no, serde_json::json!("no")), "No");
    let range = serde_json::json!({ "type": "date_range" });
    assert_eq!(
        cell(
            range.clone(),
            serde_json::json!({ "start": "2026-01-01", "end": "" })
        ),
        "2026-01-01"
    );
    assert_eq!(
        cell(
            range.clone(),
            serde_json::json!({ "start": "", "end": "2026-01-02" })
        ),
        "2026-01-02"
    );
    assert_eq!(
        cell(
            range,
            serde_json::json!({ "start": "2026-01-01", "end": "2026-01-02" })
        ),
        "2026-01-01 to 2026-01-02"
    );
    // Rows follow the question's row order, not alphabetical order.
    let grid = serde_json::json!({ "type": "matrix", "config": { "rows": ["Zebra", "Ant"] } });
    assert_eq!(
        cell(grid, serde_json::json!({ "Ant": "No", "Zebra": "Yes" })),
        "Zebra: Yes\nAnt: No"
    );
    let toggle = serde_json::json!({ "type": "toggle" });
    assert_eq!(cell(toggle, Value::Bool(false)), "No");
}

const CLAIM_FORM: &str = r#"{
    "version": 1,
    "title": "Claims",
    "settings": { "collecting": true, "allowEdits": true },
    "questions": [
        { "id": "q_many", "type": "multi_file", "label": "Receipts" },
        { "id": "q_sig", "type": "signature", "label": "Sign here" }
    ]
}"#;

const UPLOAD_PNG: &[u8] = b"\x89PNG\r\n\x1a\nsigned page";

/// One upload request: the optional question id part, then the file part.
async fn send_upload(
    app: &axum::Router,
    token: &str,
    question_id: Option<&str>,
    filename: &str,
    bytes: &[u8],
) -> axum::response::Response {
    let boundary = "----lunaformboundary";
    let mut raw = Vec::new();
    if let Some(id) = question_id {
        raw.extend(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"question_id\"\r\n\r\n{id}\r\n"
            )
            .as_bytes(),
        );
    }
    raw.extend(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        )
        .as_bytes(),
    );
    raw.extend(bytes);
    raw.extend(format!("\r\n--{boundary}--\r\n").as_bytes());
    let mut http = HttpReq::builder()
        .method(Method::POST)
        .uri(format!("/s/{token}/respond-file"))
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .header("accept", "application/json")
        .body(Body::from(raw))
        .unwrap();
    http.extensions_mut().insert(ConnectInfo(CLIENT));
    call(app, http).await
}

/// Upload with a question id and return the minted name, asserting success.
async fn upload_for(
    app: &axum::Router,
    token: &str,
    question_id: &str,
    filename: &str,
    bytes: &[u8],
) -> String {
    let res = send_upload(app, token, Some(question_id), filename, bytes).await;
    assert_eq!(res.status(), StatusCode::OK, "{filename}");
    body_json(res).await["name"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn multi_file_and_signature_attachments_are_claimed_and_removed_with_the_response() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("claims.lunaform"), CLAIM_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "claims.lunaform", crate::access::CAP_RESPOND);
    let files = files_dir(&state, "claims.lunaform");

    let first = upload_for(&app, &token, "q_many", "receipt.pdf", b"%PDF-1.1\nfirst").await;
    let second = upload_for(&app, &token, "q_many", "photo.png", UPLOAD_PNG).await;
    let sig = upload_for(&app, &token, "q_sig", "sign.png", UPLOAD_PNG).await;
    assert!(files.join(super::PENDING_DIR).join(&first).is_file());
    assert!(files.join(super::PENDING_DIR).join(&second).is_file());
    assert!(files.join(super::PENDING_DIR).join(&sig).is_file());

    let body = format!(r#"{{"answers":{{"q_many":["{first}","{second}"],"q_sig":"{sig}"}}}}"#);
    let res = call(
        &app,
        req(Method::POST, &format!("/s/{token}/respond"), &body),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let id = body_json(res).await["id"].as_str().unwrap().to_string();
    // Sending claims all three out of pending into the form's files folder.
    for name in [&first, &second, &sig] {
        assert!(files.join(name).is_file(), "{name}");
        assert!(
            !files.join(super::PENDING_DIR).join(name).exists(),
            "{name}"
        );
    }

    let form = {
        let conn = state.db.lock().unwrap();
        super::resolve_form(&conn, "photos", "claims.lunaform").unwrap()
    };
    let _ = super::delete_response(&state, "photos", &form, Some(&id)).unwrap();
    for name in [&first, &second, &sig] {
        assert!(!files.join(name).exists(), "{name} should be removed");
    }
}

#[tokio::test]
async fn attachment_questions_refuse_files_outside_their_allowed_kinds() {
    let mount = tempfile::tempdir().unwrap();
    let doc = r#"{
        "version": 1,
        "title": "Kinds",
        "settings": { "collecting": true, "allowEdits": true },
        "questions": [
            { "id": "q_any", "type": "file", "label": "Anything" },
            { "id": "q_img", "type": "file", "label": "Photo", "config": { "allowedFiles": "images" } },
            { "id": "q_pdf", "type": "multi_file", "label": "Pages", "config": { "allowedFiles": "pdf" } },
            { "id": "q_sig", "type": "signature", "label": "Sign here" }
        ]
    }"#;
    std::fs::write(mount.path().join("kinds.lunaform"), doc).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "kinds.lunaform", crate::access::CAP_RESPOND);

    // Default (both): a text file is refused with the images-or-PDF sentence.
    let res = send_upload(&app, &token, Some("q_any"), "notes.txt", b"hello").await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["error"],
        "This question only takes images or PDF files."
    );
    // The default question takes both kinds.
    upload_for(&app, &token, "q_any", "scan.pdf", b"%PDF-1.1\nscan").await;
    upload_for(&app, &token, "q_any", "photo.png", UPLOAD_PNG).await;

    // Images only: a PDF is refused.
    let res = send_upload(&app, &token, Some("q_img"), "scan.pdf", b"%PDF-1.1\nscan").await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["error"],
        "This question only takes images."
    );
    // A PDF renamed to a photo fails the content check with the same sentence.
    let res = send_upload(&app, &token, Some("q_img"), "photo.jpg", b"%PDF-1.1\nscan").await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["error"],
        "This question only takes images."
    );

    // PDF only: a PNG photo is refused.
    let res = send_upload(&app, &token, Some("q_pdf"), "photo.png", UPLOAD_PNG).await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["error"],
        "This question only takes PDF files."
    );

    // Signature: a JPG is refused, a PNG is accepted.
    let res = send_upload(
        &app,
        &token,
        Some("q_sig"),
        "sign.jpg",
        b"\xFF\xD8\xFF\xE0jpeg",
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["error"],
        "This question only takes PNG images."
    );
    upload_for(&app, &token, "q_sig", "sign.png", UPLOAD_PNG).await;

    // An id that is not on the form is refused in plain words.
    let res = send_upload(&app, &token, Some("q_missing"), "sign.png", UPLOAD_PNG).await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["error"],
        "That question isn't on this form."
    );
}

#[tokio::test]
async fn attachment_questions_refuse_files_over_their_own_limit() {
    let mount = tempfile::tempdir().unwrap();
    let doc = r#"{
        "version": 1,
        "title": "Scans",
        "settings": { "collecting": true, "allowEdits": true },
        "questions": [
            { "id": "q_small", "type": "file", "label": "Scan", "config": { "maxFileMb": 1 } }
        ]
    }"#;
    std::fs::write(mount.path().join("scans.lunaform"), doc).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "scans.lunaform", crate::access::CAP_RESPOND);

    // Just over one mebibyte is refused, and the message names the limit.
    let mut too_big = b"%PDF-1.1\n".to_vec();
    too_big.resize(1024 * 1024 + 1, b'0');
    let res = send_upload(&app, &token, Some("q_small"), "scan.pdf", &too_big).await;
    assert_eq!(res.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(
        body_json(res).await["error"],
        "That file is over 1 MB. Choose a smaller one."
    );

    // Half a mebibyte is accepted.
    let mut fits = b"%PDF-1.1\n".to_vec();
    fits.resize(512 * 1024, b'0');
    upload_for(&app, &token, "q_small", "scan.pdf", &fits).await;
}

#[tokio::test]
async fn signature_upload_accepts_a_png() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("claims.lunaform"), CLAIM_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "claims.lunaform", crate::access::CAP_RESPOND);
    let files = files_dir(&state, "claims.lunaform");

    let name = upload_for(&app, &token, "q_sig", "sign.png", UPLOAD_PNG).await;
    assert!(name.ends_with(".png"), "{name}");
    assert!(files.join(super::PENDING_DIR).join(&name).is_file());
}

#[tokio::test]
async fn uploads_without_a_question_are_refused_and_claims_recheck_the_question() {
    let mount = tempfile::tempdir().unwrap();
    let doc = r#"{
        "version": 1,
        "title": "Bind",
        "settings": { "collecting": true, "allowEdits": true },
        "questions": [
            { "id": "q_sig", "type": "signature", "label": "Sign here" },
            { "id": "q_doc", "type": "file", "label": "Doc" }
        ]
    }"#;
    std::fs::write(mount.path().join("bind.lunaform"), doc).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "bind.lunaform", crate::access::CAP_RESPOND);

    let res = send_upload(&app, &token, None, "scan.pdf", b"%PDF-1.1\nscan").await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);

    // A PDF sent for the document question can't be claimed as the signature.
    let pdf = upload_for(&app, &token, "q_doc", "scan.pdf", b"%PDF-1.1\nscan").await;
    let body = format!(r#"{{"answers":{{"q_sig":"{pdf}"}}}}"#);
    let res = call(
        &app,
        req(Method::POST, &format!("/s/{token}/respond"), &body),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

/// The sealed Stripe key lives in the form's files folder, so deleting the
/// form for good deletes the key with it.
#[test]
fn permanent_delete_removes_the_saved_stripe_key() {
    use super::{files_dir_for, remove_form_files};
    const KEY: &str = "rk_live_51HsecretLiveValue0123456789";
    let mount = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    // The files folder's name comes from the drive's layout, so the mount
    // needs a real drive marker first.
    crate::drives::drive_db::create(
        mount.path(),
        &luna_core::marker::Marker::new("photos", "Photos"),
        &luna_core::marker::pick_prefix(mount.path()).unwrap(),
    )
    .unwrap();
    let form = mount.path().join("lone.lunaform");
    std::fs::write(&form, FORM_DOC).unwrap();
    let files = files_dir_for(mount.path(), &form).unwrap();
    super::stripe_key::save_key(data.path(), &files, KEY).unwrap();
    assert!(files.join(super::PAYMENT_KEY_FILE).is_file());

    remove_form_files(mount.path(), &form);
    assert!(!files.exists());
    assert!(
        super::stripe_key::load_key(data.path(), &files)
            .unwrap()
            .is_none()
    );
}

/// A request that looks like it came to the page over `host`, so the https
/// rule for payments sees a real address.
fn req_on_host(method: Method, uri: &str, body: &str, host: &str) -> HttpReq<Body> {
    let mut http = req(method, uri, body);
    http.headers_mut().insert(
        axum::http::header::HOST,
        host.parse().expect("a valid host header"),
    );
    http
}

const PAID_FORM: &str = r#"{
    "version": 1,
    "title": "Class trip",
    "settings": { "collecting": true, "allowEdits": true },
    "questions": [
        { "id": "q_1", "type": "short_text", "label": "Name" },
        { "id": "p_1", "type": "payment", "label": "Pay",
          "config": { "amountMode": "fixed", "amountMinor": 1250, "currency": "usd",
                      "publishableKey": "pk_test_example" } }
    ]
}"#;

#[tokio::test]
async fn payment_intent_refuses_a_form_with_no_payment() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("rsvp.lunaform"), FORM_DOC).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "rsvp.lunaform", crate::access::CAP_RESPOND);

    let res = call(
        &app,
        req_on_host(
            Method::POST,
            &format!("/s/{token}/payment-intent"),
            r#"{"answers":{}}"#,
            "localhost",
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(body_json(res).await["error"], "This form has no payment.");
}

#[tokio::test]
async fn payment_intent_refuses_a_form_with_no_saved_stripe_key() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("trip.lunaform"), PAID_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "trip.lunaform", crate::access::CAP_RESPOND);

    let res = call(
        &app,
        req_on_host(
            Method::POST,
            &format!("/s/{token}/payment-intent"),
            r#"{"answers":{"q_1":"Ada"}}"#,
            "localhost",
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["error"],
        "This form needs a Stripe key before it can take payments."
    );
}

#[tokio::test]
async fn payment_intent_refuses_a_plain_http_link_off_this_machine() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("trip.lunaform"), PAID_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "trip.lunaform", crate::access::CAP_RESPOND);

    let res = call(
        &app,
        req_on_host(
            Method::POST,
            &format!("/s/{token}/payment-intent"),
            r#"{"answers":{}}"#,
            "photos.example.com",
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["error"],
        "Payments only work on secure (https) links."
    );
}

#[tokio::test]
async fn payment_intent_accepts_a_forwarded_https_link_and_moves_on_to_the_key_check() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("trip.lunaform"), PAID_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "trip.lunaform", crate::access::CAP_RESPOND);

    let mut http = req_on_host(
        Method::POST,
        &format!("/s/{token}/payment-intent"),
        r#"{"answers":{}}"#,
        "photos.example.com",
    );
    http.headers_mut().insert(
        "x-forwarded-proto",
        axum::http::HeaderValue::from_static("https"),
    );
    let res = call(&app, http).await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["error"],
        "This form needs a Stripe key before it can take payments."
    );
}

#[tokio::test]
async fn payment_intent_refuses_a_form_that_is_no_longer_collecting() {
    let closed = PAID_FORM.replace("\"collecting\": true", "\"collecting\": false");
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("trip.lunaform"), closed).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "trip.lunaform", crate::access::CAP_RESPOND);

    let res = call(
        &app,
        req_on_host(
            Method::POST,
            &format!("/s/{token}/payment-intent"),
            r#"{"answers":{}}"#,
            "localhost",
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        body_json(res).await["error"],
        "This form isn't collecting answers anymore."
    );
}

/// How many live responses the form's database holds (zero before the first save).
fn live_responses(form: &std::path::Path) -> u64 {
    let db = super::store::db_path_for(form).unwrap();
    if !db.exists() {
        return 0;
    }
    super::store::FormStore::open(&db)
        .unwrap()
        .live_count()
        .unwrap()
}

const DOUBLE_PAY_FORM: &str = r#"{
    "version": 1,
    "title": "Two fees",
    "settings": { "collecting": true, "allowEdits": false },
    "questions": [
        { "id": "p_1", "type": "payment", "label": "Entry",
          "config": { "amountMode": "fixed", "amountMinor": 500, "currency": "usd",
                      "publishableKey": "pk_test_example" } },
        { "id": "p_2", "type": "payment", "label": "Lunch",
          "config": { "amountMode": "fixed", "amountMinor": 900, "currency": "usd",
                      "publishableKey": "pk_test_example" } }
    ]
}"#;

#[tokio::test]
async fn paid_submit_refuses_a_missing_payment_and_saves_nothing() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("trip.lunaform"), PAID_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "trip.lunaform", crate::access::CAP_RESPOND);

    // The payment is required even though its form flag is not set.
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            r#"{"answers":{"q_1":"Ada"}}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["error"],
        "\"Pay\" still needs an answer."
    );
    assert_eq!(live_responses(&mount.path().join("trip.lunaform")), 0);
}

#[tokio::test]
async fn paid_submit_refuses_a_payment_id_that_is_not_a_stripe_intent() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("trip.lunaform"), PAID_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "trip.lunaform", crate::access::CAP_RESPOND);

    // A card number or a made-up string never counts as proof of payment.
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            r#"{"answers":{"q_1":"Ada","p_1":"card_4242"}}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["error"],
        "Check \"Pay\". Pay again before sending."
    );
    assert_eq!(live_responses(&mount.path().join("trip.lunaform")), 0);
}

#[tokio::test]
async fn paid_submit_needs_a_saved_stripe_key_before_it_checks_anything() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("trip.lunaform"), PAID_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "trip.lunaform", crate::access::CAP_RESPOND);

    // A well-formed id gets past validation, then stops at the missing key.
    // Nothing is fetched and nothing is saved.
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            r#"{"answers":{"q_1":"Ada","p_1":"pi_3Example0123"}}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["error"],
        "This form needs a Stripe key before it can take payments."
    );
    assert_eq!(live_responses(&mount.path().join("trip.lunaform")), 0);
}

#[tokio::test]
async fn a_form_with_two_shown_payments_takes_neither_before_stripe_is_asked() {
    let mount = tempfile::tempdir().unwrap();
    std::fs::write(mount.path().join("two.lunaform"), DOUBLE_PAY_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "two.lunaform", crate::access::CAP_RESPOND);

    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            r#"{"answers":{"p_1":"pi_one_1","p_2":"pi_two_2"}}"#,
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["error"],
        "This form has more than one payment. Luna can take one payment per response."
    );
    assert_eq!(live_responses(&mount.path().join("two.lunaform")), 0);
}

#[tokio::test]
async fn an_edit_keeps_the_payment_it_was_made_with_and_guests_never_see_it() {
    let url = stripe_stand_in(200, intent_body("succeeded", 1250, &stub_tag()));
    let (_m, _d, app, _state, token, form) = paid_form_with_stripe(&url, None);

    // The browser asks for the intent first, which records the charge against
    // this form; the respond submit and the edit both check that record.
    let res = intent_request(&app, &token, r#"{"answers":{"q_1":"Ada"}}"#).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(body_json(res).await["id"], STUB_PAYMENT);

    // The paid submit saves the response and hands the respondent the edit
    // secret. The store keeps only its hash.
    let res = submit_paid(&app, &token, "Ada").await;
    assert_eq!(res.status(), StatusCode::OK);
    let first = body_json(res).await;
    let id = first["id"].as_str().unwrap().to_string();
    let edit_secret = first["edit_token"].as_str().unwrap().to_string();

    // The edit sends a different payment. Luna keeps the stored one, checks
    // that charge against the edited price, and ignores the value it was sent
    // with, while the text answer still changes.
    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            &format!(
                r#"{{"answers":{{"q_1":"Grace","p_1":"pi_swapped_2"}},"edit_token":"{edit_secret}","response_id":"{id}"}}"#
            ),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(body_json(res).await["id"], id.as_str());
    let db = super::store::db_path_for(&form).unwrap();
    let store = super::store::FormStore::open(&db).unwrap();
    let rec = store.get(&id).unwrap().unwrap();
    assert_eq!(rec.answers["q_1"], "Grace");
    assert_eq!(rec.answers["p_1"], STUB_PAYMENT);
    assert_eq!(rec.payment_id.as_deref(), Some(STUB_PAYMENT));
    assert_eq!(store.live_count().unwrap(), 1);

    // The respondent's own lookup shows the text answer, not the payment id.
    let res = call(
        &app,
        req(
            Method::GET,
            &format!("/s/{token}/respond?edit_token={edit_secret}"),
            "",
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    assert_eq!(v["answers"]["q_1"], "Grace");
    assert!(
        v["answers"].get("p_1").is_none(),
        "a guest lookup must not carry the payment id: {v}"
    );
    assert!(v.get("payment_id").is_none(), "no payment_id field: {v}");
    assert!(
        !v.to_string().contains(STUB_PAYMENT),
        "the Stripe id appears nowhere in a guest lookup: {v}"
    );
}

#[tokio::test]
async fn a_closed_form_refuses_an_edit_to_a_paid_response() {
    let mount = tempfile::tempdir().unwrap();
    let form = mount.path().join("trip.lunaform");
    std::fs::write(&form, PAID_FORM).unwrap();
    let (_dir, app, state) = test_app(mount.path());
    let token = insert_link(&state, "trip.lunaform", crate::access::CAP_RESPOND);

    let edit_secret = "edit-secret-for-a-closed-paid-response";
    let db = super::store::db_path_for(&form).unwrap();
    let mut store = super::store::FormStore::open(&db).unwrap();
    let saved = json!({ "q_1": "Ada", "p_1": "pi_saved_1" })
        .as_object()
        .unwrap()
        .clone();
    let edit_hash = blake3::hash(edit_secret.as_bytes()).to_hex().to_string();
    store
        .insert_paid("r_paid", &edit_hash, 1, &saved, &[], "pi_saved_1")
        .unwrap();
    drop(store);

    let closed = std::fs::read_to_string(&form)
        .unwrap()
        .replace("\"collecting\": true", "\"collecting\": false");
    std::fs::write(&form, closed).unwrap();

    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            &format!(
                r#"{{"answers":{{"q_1":"Grace","p_1":"pi_saved_1"}},"edit_token":"{edit_secret}","response_id":"r_paid"}}"#
            ),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        body_json(res).await["error"],
        "This form isn't collecting answers anymore."
    );
    let store = super::store::FormStore::open(&db).unwrap();
    let rec = store.get("r_paid").unwrap().unwrap();
    assert_eq!(rec.answers["q_1"], "Ada");
    assert_eq!(store.live_count().unwrap(), 1);
}

#[test]
fn a_retried_payment_finds_the_response_it_already_saved() {
    // The store side of a retry: the same payment id arriving a second time
    // (a double send, or a reload after the charge) must not save again.
    let mount = tempfile::tempdir().unwrap();
    let form = mount.path().join("trip.lunaform");
    std::fs::write(&form, PAID_FORM).unwrap();
    let db = super::store::db_path_for(&form).unwrap();
    let mut store = super::store::FormStore::open(&db).unwrap();
    let answers = json!({ "q_1": "Ada", "p_1": "pi_once_1" })
        .as_object()
        .unwrap()
        .clone();

    let first = store
        .insert_paid("r_first", "hash_first", 1, &answers, &[], "pi_once_1")
        .unwrap();
    assert_eq!(first, super::store::InsertPaid::Inserted);

    // The retry is told which response holds the payment and writes nothing,
    // so the submit can return success without a second edit secret.
    let retry = store
        .insert_paid("r_retry", "hash_retry", 2, &answers, &[], "pi_once_1")
        .unwrap();
    assert_eq!(
        retry,
        super::store::InsertPaid::AlreadySaved("r_first".to_string())
    );
    assert_eq!(store.live_count().unwrap(), 1);
    assert!(store.get("r_retry").unwrap().is_none());
    assert_eq!(
        store.find_by_payment("pi_once_1").unwrap().as_deref(),
        Some("r_first")
    );
}

#[test]
fn a_payment_used_for_one_response_cannot_pay_for_a_different_one() {
    // A different response that names a payment already saved is refused as a
    // duplicate, and the first response keeps its own answers.
    let mount = tempfile::tempdir().unwrap();
    let form = mount.path().join("trip.lunaform");
    std::fs::write(&form, PAID_FORM).unwrap();
    let db = super::store::db_path_for(&form).unwrap();
    let mut store = super::store::FormStore::open(&db).unwrap();
    let ada = json!({ "q_1": "Ada", "p_1": "pi_reused_1" })
        .as_object()
        .unwrap()
        .clone();
    let grace = json!({ "q_1": "Grace", "p_1": "pi_reused_1" })
        .as_object()
        .unwrap()
        .clone();

    store
        .insert_paid("r_ada", "hash_ada", 1, &ada, &[], "pi_reused_1")
        .unwrap();
    let again = store
        .insert_paid("r_grace", "hash_grace", 2, &grace, &[], "pi_reused_1")
        .unwrap();
    assert_eq!(
        again,
        super::store::InsertPaid::AlreadySaved("r_ada".to_string())
    );
    assert_eq!(store.live_count().unwrap(), 1);
    assert_eq!(store.get("r_ada").unwrap().unwrap().answers["q_1"], "Ada");
}

// ---- Paid submits against a stand-in for Stripe ----------------------------

/// A local server that answers every request with one canned PaymentIntent
/// body, so the paid-submit path runs end to end without reaching Stripe.
/// Returns its base URL. The thread ends with the test process.
fn stripe_stand_in(status: u16, body: String) -> String {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { break };
            let mut buf = [0u8; 2048];
            let mut seen = Vec::new();
            while !seen.windows(4).any(|w| w == b"\r\n\r\n") {
                match stream.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => seen.extend_from_slice(&buf[..n]),
                }
            }
            let reply = format!(
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(reply.as_bytes());
        }
    });
    format!("http://{addr}/v1/payment_intents")
}

const STUB_FORM_TAG: &str = "stubformtag";
const STUB_PAYMENT: &str = "pi_stub_1";

/// An intent body as Stripe would return it for the stub payment.
fn intent_body(status: &str, amount: i64, form_tag: &str) -> String {
    json!({
        "id": STUB_PAYMENT,
        "client_secret": "pi_stub_1_secret_x",
        "status": status,
        "amount": amount,
        "currency": "usd",
        "metadata": { "form": form_tag },
    })
    .to_string()
}

type PaidForm = (
    tempfile::TempDir,
    tempfile::TempDir,
    axum::Router,
    crate::AppState,
    String,
    std::path::PathBuf,
);

/// A paid form with a saved key that talks to `stripe_url`. Returns the mount,
/// data dir, app, state, the guest link token and the form's path. `max` sets
/// maxResponses.
fn paid_form_with_stripe(stripe_url: &str, max: Option<u64>) -> PaidForm {
    let mount = tempfile::tempdir().unwrap();
    let form = mount.path().join("trip.lunaform");
    let doc = match max {
        Some(n) => PAID_FORM.replace(
            "\"allowEdits\": true",
            &format!("\"allowEdits\": true, \"maxResponses\": {n}"),
        ),
        None => PAID_FORM.to_string(),
    };
    std::fs::write(&form, doc).unwrap();
    let (dir, app, state) = test_app(mount.path());
    let files = super::files_dir_for(mount.path(), &form).unwrap();
    std::fs::create_dir_all(&files).unwrap();
    let key = format!("sk_test_stub{}", Uuid::new_v4().simple());
    super::stripe_key::save_key_tagged(&state.data_dir, &files, &key, STUB_FORM_TAG).unwrap();
    super::stripe::route_key_to(&key, stripe_url);
    let token = insert_link(&state, "trip.lunaform", crate::access::CAP_RESPOND);
    (mount, dir, app, state, token, form)
}

async fn submit_paid(app: &axum::Router, token: &str, name: &str) -> axum::response::Response {
    call(
        app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            &format!(r#"{{"answers":{{"q_1":"{name}","p_1":"{STUB_PAYMENT}"}}}}"#),
        ),
    )
    .await
}

fn stub_tag() -> String {
    super::payment_form_tag(STUB_FORM_TAG)
}

#[tokio::test]
async fn a_verified_paid_submit_saves_the_response_with_its_payment() {
    let url = stripe_stand_in(200, intent_body("succeeded", 1250, &stub_tag()));
    let (_m, _d, app, _state, token, form) = paid_form_with_stripe(&url, None);

    let res = submit_paid(&app, &token, "Ada").await;
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    assert_eq!(v["ok"], true);
    assert!(v["edit_token"].is_string());

    let db = super::store::db_path_for(&form).unwrap();
    let store = super::store::FormStore::open(&db).unwrap();
    let id = store.find_by_payment(STUB_PAYMENT).unwrap().unwrap();
    assert_eq!(v["id"], id.as_str());
    let rec = store.get(&id).unwrap().unwrap();
    assert_eq!(rec.answers["q_1"], "Ada");
    assert_eq!(rec.payment_id.as_deref(), Some(STUB_PAYMENT));
    assert_eq!(store.live_count().unwrap(), 1);
}

#[tokio::test]
async fn a_payment_that_does_not_check_out_saves_nothing() {
    let wrong_tag = super::payment_form_tag("some-other-form");
    let cases = [
        (
            "not paid",
            intent_body("requires_payment_method", 1250, &stub_tag()),
        ),
        ("wrong amount", intent_body("succeeded", 100, &stub_tag())),
        ("wrong form", intent_body("succeeded", 1250, &wrong_tag)),
    ];
    for (label, body) in cases {
        let url = stripe_stand_in(200, body);
        let (_m, _d, app, _state, token, form) = paid_form_with_stripe(&url, None);
        let res = submit_paid(&app, &token, "Ada").await;
        assert_eq!(res.status(), StatusCode::PAYMENT_REQUIRED, "{label}");
        assert_eq!(
            body_json(res).await["error"],
            "Luna could not confirm this payment. If you were charged, try sending again.",
            "{label}"
        );
        assert_eq!(live_responses(&form), 0, "{label}");
    }
}

#[tokio::test]
async fn a_paid_submit_saves_nothing_when_stripe_cannot_be_reached() {
    // A port nobody listens on: bind, note the address, close.
    let closed = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        format!("http://{}/v1/payment_intents", l.local_addr().unwrap())
    };
    let (_m, _d, app, _state, token, form) = paid_form_with_stripe(&closed, None);
    let res = submit_paid(&app, &token, "Ada").await;
    assert_eq!(res.status(), StatusCode::PAYMENT_REQUIRED);
    assert_eq!(live_responses(&form), 0);

    // A Stripe server error is treated the same way.
    let url = stripe_stand_in(500, "{}".to_string());
    let (_m, _d, app, _state, token, form) = paid_form_with_stripe(&url, None);
    let res = submit_paid(&app, &token, "Ada").await;
    assert_eq!(res.status(), StatusCode::PAYMENT_REQUIRED);
    assert_eq!(live_responses(&form), 0);
}

#[tokio::test]
async fn sending_the_same_paid_answers_again_succeeds_without_saving_twice() {
    let url = stripe_stand_in(200, intent_body("succeeded", 1250, &stub_tag()));
    let (_m, _d, app, _state, token, form) = paid_form_with_stripe(&url, None);

    let first = body_json(submit_paid(&app, &token, "Ada").await).await;
    let res = submit_paid(&app, &token, "Ada").await;
    assert_eq!(res.status(), StatusCode::OK);
    let again = body_json(res).await;
    assert_eq!(again["ok"], true);
    assert_eq!(again["id"], first["id"]);
    assert!(again["edit_token"].is_null());
    assert_eq!(live_responses(&form), 1);
}

#[tokio::test]
async fn a_retry_still_succeeds_when_its_own_response_filled_the_form() {
    let url = stripe_stand_in(200, intent_body("succeeded", 1250, &stub_tag()));
    let (_m, _d, app, _state, token, form) = paid_form_with_stripe(&url, Some(1));

    let first = submit_paid(&app, &token, "Ada").await;
    assert_eq!(first.status(), StatusCode::OK);
    // The form is now full, but this payment already holds the last slot.
    let res = submit_paid(&app, &token, "Ada").await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(body_json(res).await["ok"], true);
    assert_eq!(live_responses(&form), 1);
}

#[tokio::test]
async fn a_payment_cannot_be_reused_for_different_answers() {
    let url = stripe_stand_in(200, intent_body("succeeded", 1250, &stub_tag()));
    let (_m, _d, app, _state, token, form) = paid_form_with_stripe(&url, None);

    assert_eq!(
        submit_paid(&app, &token, "Ada").await.status(),
        StatusCode::OK
    );
    let res = submit_paid(&app, &token, "Grace").await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
    let v = body_json(res).await;
    assert!(
        v.get("id").is_none(),
        "the saved response id must not leak: {v}"
    );

    let db = super::store::db_path_for(&form).unwrap();
    let store = super::store::FormStore::open(&db).unwrap();
    let id = store.find_by_payment(STUB_PAYMENT).unwrap().unwrap();
    assert_eq!(store.get(&id).unwrap().unwrap().answers["q_1"], "Ada");
    assert_eq!(store.live_count().unwrap(), 1);
}

#[tokio::test]
async fn a_verified_payment_is_saved_even_if_the_form_filled_up_meanwhile() {
    let url = stripe_stand_in(200, intent_body("succeeded", 1250, &stub_tag()));
    let (_m, _d, app, _state, token, form) = paid_form_with_stripe(&url, Some(1));

    // Someone else took the last slot after this respondent started paying.
    let db = super::store::db_path_for(&form).unwrap();
    let mut store = super::store::FormStore::open(&db).unwrap();
    let other = json!({ "q_1": "Early bird" }).as_object().unwrap().clone();
    store
        .insert_with_numbers("r_early", "hash_early", 1, &other, &[])
        .unwrap();
    drop(store);

    let res = submit_paid(&app, &token, "Ada").await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(live_responses(&form), 2);
}

#[tokio::test]
async fn a_verified_payment_is_saved_even_if_the_form_closed_meanwhile() {
    let url = stripe_stand_in(200, intent_body("succeeded", 1250, &stub_tag()));
    let (_m, _d, app, _state, token, form) = paid_form_with_stripe(&url, None);

    // The owner stopped collecting after this respondent started paying. The
    // money has already moved, so the response must still be saved.
    let doc = std::fs::read_to_string(&form)
        .unwrap()
        .replace("\"collecting\": true", "\"collecting\": false");
    std::fs::write(&form, doc).unwrap();

    let res = submit_paid(&app, &token, "Ada").await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(live_responses(&form), 1);
}

async fn intent_request(app: &axum::Router, token: &str, body: &str) -> axum::response::Response {
    call(
        app,
        req_on_host(
            Method::POST,
            &format!("/s/{token}/payment-intent"),
            body,
            "localhost",
        ),
    )
    .await
}

#[tokio::test]
async fn payment_intent_hands_back_a_payment_already_made_at_the_same_price() {
    let url = stripe_stand_in(200, intent_body("succeeded", 1250, &stub_tag()));
    let (_m, _d, app, _state, token, _form) = paid_form_with_stripe(&url, None);

    let res = intent_request(
        &app,
        &token,
        &format!(r#"{{"answers":{{"q_1":"Ada"}},"intent_id":"{STUB_PAYMENT}"}}"#),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    assert_eq!(v["id"], STUB_PAYMENT);
    assert_eq!(v["paid"], true);
}

#[tokio::test]
async fn payment_intent_rehydrates_a_paid_payment_after_the_form_closes() {
    let url = stripe_stand_in(200, intent_body("succeeded", 1250, &stub_tag()));
    let (_m, _d, app, _state, token, form) = paid_form_with_stripe(&url, None);
    let closed = PAID_FORM.replace("\"collecting\": true", "\"collecting\": false");
    std::fs::write(&form, closed).unwrap();

    let res = intent_request(
        &app,
        &token,
        &format!(r#"{{"answers":{{"q_1":"Ada"}},"intent_id":"{STUB_PAYMENT}"}}"#),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    assert_eq!(v["id"], STUB_PAYMENT);
    assert_eq!(v["paid"], true);
}

#[tokio::test]
async fn payment_intent_rehydrates_a_paid_payment_after_the_form_fills() {
    let url = stripe_stand_in(200, intent_body("succeeded", 1250, &stub_tag()));
    let (_m, _d, app, _state, token, _form) = paid_form_with_stripe(&url, Some(1));
    let filled = submit_paid(&app, &token, "Ada").await;
    assert_eq!(filled.status(), StatusCode::OK);

    let res = intent_request(
        &app,
        &token,
        &format!(r#"{{"answers":{{"q_1":"Ada"}},"intent_id":"{STUB_PAYMENT}"}}"#),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(body_json(res).await["paid"], true);
}

#[tokio::test]
async fn payment_intent_hands_back_an_open_payment_instead_of_starting_another() {
    let url = stripe_stand_in(
        200,
        intent_body("requires_payment_method", 1250, &stub_tag()),
    );
    let (_m, _d, app, _state, token, _form) = paid_form_with_stripe(&url, None);

    let res = intent_request(
        &app,
        &token,
        &format!(r#"{{"answers":{{"q_1":"Ada"}},"intent_id":"{STUB_PAYMENT}"}}"#),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    assert_eq!(v["id"], STUB_PAYMENT);
    assert_eq!(v["paid"], false);
    assert_eq!(v["client_secret"], "pi_stub_1_secret_x");
}

// ---- Payment wiring: key safety, intent edge cases, retries ----------------

/// Like [`paid_form_with_stripe`], for a form document of the test's own.
fn paid_doc_with_stripe(doc: &str, stripe_url: &str) -> PaidForm {
    let mount = tempfile::tempdir().unwrap();
    let form = mount.path().join("trip.lunaform");
    std::fs::write(&form, doc).unwrap();
    let (dir, app, state) = test_app(mount.path());
    let files = super::files_dir_for(mount.path(), &form).unwrap();
    std::fs::create_dir_all(&files).unwrap();
    let key = format!("sk_test_stub{}", Uuid::new_v4().simple());
    super::stripe_key::save_key_tagged(&state.data_dir, &files, &key, STUB_FORM_TAG).unwrap();
    super::stripe::route_key_to(&key, stripe_url);
    let token = insert_link(&state, "trip.lunaform", crate::access::CAP_RESPOND);
    (mount, dir, app, state, token, form)
}

#[tokio::test]
async fn a_required_payment_still_gets_its_payment_started() {
    let required = PAID_FORM.replace(
        "\"label\": \"Pay\",",
        "\"label\": \"Pay\", \"required\": true,",
    );
    let url = stripe_stand_in(
        200,
        intent_body("requires_payment_method", 1250, &stub_tag()),
    );
    let (_m, _d, app, _state, token, _form) = paid_doc_with_stripe(&required, &url);

    let res = intent_request(&app, &token, r#"{"answers":{"q_1":"Ada"}}"#).await;
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    assert_eq!(v["id"], STUB_PAYMENT);
    assert_eq!(v["publishable_key"], "pk_test_example");
}

#[tokio::test]
async fn a_secret_key_in_the_publishable_field_is_never_handed_out() {
    let secret = PAID_FORM.replace("pk_test_example", "sk_live_oops_a_secret");
    let url = stripe_stand_in(
        200,
        intent_body("requires_payment_method", 1250, &stub_tag()),
    );
    let (_m, _d, app, _state, token, _form) = paid_doc_with_stripe(&secret, &url);

    // The intent route refuses instead of echoing the value to the browser.
    let res = intent_request(&app, &token, r#"{"answers":{"q_1":"Ada"}}"#).await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    let v = body_json(res).await;
    assert!(!v.to_string().contains("sk_live"), "{v}");

    // The form document the respond page loads carries no such value either,
    // and the page refuses to show a payment form it cannot take payments with.
    let res = call(&app, req(Method::GET, &format!("/s/{token}"), "")).await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
    let doc = body_json(res).await;
    assert!(!doc.to_string().contains("sk_live"), "{doc}");
    assert_eq!(
        doc["error"],
        "This form isn't ready to take payments. Ask the person who shared it to finish the Stripe setup."
    );

    // A real publishable key is left alone.
    let (_m2, _d2, app2, _s2, token2, _f2) = paid_doc_with_stripe(PAID_FORM, &url);
    let res = call(&app2, req(Method::GET, &format!("/s/{token2}"), "")).await;
    let doc = body_json(res).await;
    assert_eq!(
        doc["form"]["questions"][1]["config"]["publishableKey"],
        "pk_test_example"
    );
}

#[tokio::test]
async fn a_payment_the_logic_hides_gets_no_payment_started() {
    let hidden = PAID_FORM.replace(
        "\"label\": \"Pay\",",
        r#""label": "Pay", "logic": { "actions": ["show"], "conditions": {
            "type": "group", "operator": "and", "items": [
              { "type": "condition", "questionId": "q_1", "op": "equals", "value": "Never" } ] } },"#,
    );
    let url = stripe_stand_in(
        200,
        intent_body("requires_payment_method", 1250, &stub_tag()),
    );
    let (_m, _d, app, _state, token, _form) = paid_doc_with_stripe(&hidden, &url);

    let res = intent_request(&app, &token, r#"{"answers":{"q_1":"Ada"}}"#).await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["error"],
        "This form takes no payment for these answers."
    );
}

#[tokio::test]
async fn a_stripe_outage_on_a_reload_does_not_start_a_second_payment() {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!(
        "http://{}/v1/payment_intents",
        listener.local_addr().unwrap()
    );
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let log = seen.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { break };
            let mut buf = [0u8; 2048];
            let mut head = Vec::new();
            while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                match stream.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => head.extend_from_slice(&buf[..n]),
                }
            }
            let line = String::from_utf8_lossy(&head)
                .lines()
                .next()
                .unwrap_or("")
                .to_string();
            log.lock().unwrap().push(line);
            let _ = stream
                .write_all(b"HTTP/1.1 503 X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        }
    });
    let (_m, _d, app, _state, token, _form) = paid_doc_with_stripe(PAID_FORM, &url);

    let res = intent_request(
        &app,
        &token,
        &format!(r#"{{"answers":{{"q_1":"Ada"}},"intent_id":"{STUB_PAYMENT}"}}"#),
    )
    .await;
    assert_eq!(res.status(), StatusCode::BAD_GATEWAY);
    let lines = seen.lock().unwrap().clone();
    assert!(!lines.is_empty());
    assert!(
        lines.iter().all(|l| l.starts_with("GET ")),
        "no new payment may be created while Stripe cannot say what the old one is: {lines:?}"
    );
}

#[tokio::test]
async fn an_unpaid_response_on_a_form_that_later_gained_a_payment_can_still_be_edited() {
    let url = stripe_stand_in(200, intent_body("succeeded", 1250, &stub_tag()));
    let (_m, _d, app, _state, token, form) = paid_doc_with_stripe(PAID_FORM, &url);

    let secret = "edit-secret-for-an-unpaid-response";
    let db = super::store::db_path_for(&form).unwrap();
    let mut store = super::store::FormStore::open(&db).unwrap();
    let saved = json!({ "q_1": "Ada" }).as_object().unwrap().clone();
    let hash = blake3::hash(secret.as_bytes()).to_hex().to_string();
    store.insert("r_old", &hash, 1, &saved).unwrap();
    drop(store);

    let res = call(
        &app,
        req(
            Method::POST,
            &format!("/s/{token}/respond"),
            &format!(
                r#"{{"answers":{{"q_1":"Grace"}},"edit_token":"{secret}","response_id":"r_old"}}"#
            ),
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let store = super::store::FormStore::open(&db).unwrap();
    let rec = store.get("r_old").unwrap().unwrap();
    assert_eq!(rec.answers["q_1"], "Grace");
    assert_eq!(rec.payment_id, None);
}

#[tokio::test]
async fn retrying_a_paid_submit_with_an_attachment_gets_the_saved_response_back() {
    let doc = PAID_FORM.replace(
        "{ \"id\": \"q_1\", \"type\": \"short_text\", \"label\": \"Name\" },",
        "{ \"id\": \"q_1\", \"type\": \"short_text\", \"label\": \"Name\" },\n        { \"id\": \"q_file\", \"type\": \"file\", \"label\": \"Receipt\" },",
    );
    let url = stripe_stand_in(200, intent_body("succeeded", 1250, &stub_tag()));
    let (_m, _d, app, _state, token, form) = paid_doc_with_stripe(&doc, &url);

    let res = send_upload(&app, &token, Some("q_file"), "r.pdf", b"%PDF-1.1\n").await;
    assert_eq!(res.status(), StatusCode::OK);
    let name = body_json(res).await["name"].as_str().unwrap().to_string();
    let body = format!(r#"{{"answers":{{"q_1":"Ada","q_file":"{name}","p_1":"{STUB_PAYMENT}"}}}}"#);
    let send = || {
        call(
            &app,
            req(Method::POST, &format!("/s/{token}/respond"), &body),
        )
    };
    let first = send().await;
    assert_eq!(first.status(), StatusCode::OK);
    let first_id = body_json(first).await["id"].clone();

    // The first send moved the file out of the pending folder. The same
    // answers sent again are the same response, not an attachment error.
    let second = send().await;
    assert_eq!(second.status(), StatusCode::OK);
    assert_eq!(body_json(second).await["id"], first_id);
    assert_eq!(live_responses(&form), 1);
}

#[cfg(unix)]
#[test]
fn a_key_file_that_is_a_link_is_replaced_not_written_through() {
    let mount = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let target = outside.path().join("victim.txt");
    std::fs::write(&target, "keep me").unwrap();
    let files = mount.path().join("files");
    std::fs::create_dir_all(&files).unwrap();
    std::os::unix::fs::symlink(&target, files.join(super::PAYMENT_KEY_FILE)).unwrap();

    super::stripe_key::save_key(data.path(), &files, "rk_test_abc123").unwrap();
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "keep me");
    let written = files.join(super::PAYMENT_KEY_FILE);
    assert!(
        !std::fs::symlink_metadata(&written)
            .unwrap()
            .file_type()
            .is_symlink()
    );
}

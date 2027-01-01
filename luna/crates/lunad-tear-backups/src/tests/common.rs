//! Shared helpers for the backups Tear suite.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lunad::backup::offsite::crypto::{self, Signer, UserKeys};
use lunad::db;
use lunad_tear_host::{ADMIN_CLIENT, ADMIN_ID, LunaApp, LunaHost};
use serde_json::{Value, json};
use tear_host::{Failure, World};

pub const BACKUP_DRIVE_ID: &str = "backup";
pub const BACKUP_DRIVE_LABEL: &str = "Backup";
pub const PHRASE_ENTROPY: [u8; 32] = [0x42; 32];
pub const PHRASE_LUNA_ID: &str = "luna-tear-phrase";

pub fn fail(tag: &str, msg: impl Into<String>) -> Failure {
    Failure::assert(tag, msg.into())
}

pub fn admin() -> &'static str {
    ADMIN_CLIENT
}

pub fn member() -> &'static str {
    lunad_tear_host::MEMBER_CLIENT
}

/// Put a second adopted drive (`backup`) into the trial, so a local backup has
/// a target different from the `photos` source drive.
pub fn ensure_backup_drive<S>(w: &World<'_, S>) -> Result<(), Failure> {
    let app = w.app::<LunaApp>("luna");
    let state = app.state();
    {
        let conn = state.db.lock().unwrap_or_else(|p| p.into_inner());
        if db::get_drive(&conn, BACKUP_DRIVE_ID)
            .map_err(|e| fail("setup", format!("could not read drives: {e}")))?
            .is_some()
        {
            return Ok(());
        }
    }
    let root = state.data_dir.join("backup-drive");
    std::fs::create_dir_all(&root)
        .map_err(|e| fail("setup", format!("could not create backup drive dir: {e}")))?;
    let prefix = luna_core::marker::pick_prefix(&root)
        .map_err(|e| fail("setup", format!("could not pick drive prefix: {e}")))?;
    let marker = luna_core::marker::Marker::new(BACKUP_DRIVE_ID, BACKUP_DRIVE_LABEL);
    drop(
        lunad::drives::drive_db::create(&root, &marker, &prefix).map_err(|e| {
            fail(
                "setup",
                format!("could not create backup drive marker: {e}"),
            )
        })?,
    );
    let root_text = root
        .to_str()
        .ok_or_else(|| fail("setup", "backup drive path is not UTF-8"))?;
    let conn = state.db.lock().unwrap_or_else(|p| p.into_inner());
    db::upsert_drive(
        &conn,
        BACKUP_DRIVE_ID,
        BACKUP_DRIVE_LABEL,
        "as_is",
        "ext4",
        "sdb",
        root_text,
    )
    .map_err(|e| fail("setup", format!("could not register backup drive: {e}")))?;
    Ok(())
}

/// Give the seeded Member explicit capabilities on a drive path, idempotently.
pub fn grant_member<S>(
    w: &World<'_, S>,
    drive_id: &str,
    path: &str,
    caps: i64,
) -> Result<(), Failure> {
    let app = w.app::<LunaApp>("luna");
    let state = app.state();
    let conn = state.db.lock().unwrap_or_else(|p| p.into_inner());
    let existing = db::list_access_members_for_user(&conn, lunad_tear_host::MEMBER_ID)
        .map_err(|e| fail("setup", format!("could not read grants: {e}")))?;
    if existing
        .iter()
        .any(|r| r.drive_id == drive_id && r.path == path && r.caps & caps == caps)
    {
        return Ok(());
    }
    let id = format!(
        "tear-grant-{}-{}-{}",
        drive_id,
        path.replace('/', "-"),
        caps
    );
    db::insert_access_member(
        &conn,
        &db::AccessMemberRow {
            id,
            subject_kind: lunad::access::KIND_PATH.to_string(),
            drive_id: drive_id.to_string(),
            path: path.to_string(),
            album_id: String::new(),
            user_id: lunad_tear_host::MEMBER_ID.to_string(),
            caps,
            created_by: ADMIN_ID.to_string(),
        },
    )
    .map_err(|e| fail("setup", format!("could not grant member access: {e}")))?;
    Ok(())
}

/// Wait briefly for a backup's background run to finish or record an error.
/// The host's settle does not wait for drive backup runs, and Tear steps are
/// otherwise faster than the copy itself.
pub fn wait_for_drive_run<S>(w: &World<'_, S>, id: &str) -> Result<(), Failure> {
    let app = w.app::<LunaApp>("luna");
    let state = app.state();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let (running, pending) = {
            let conn = state.db.lock().unwrap_or_else(|p| p.into_inner());
            let row = db::get_protection(&conn, id).ok().flatten();
            let pending = row
                .as_ref()
                .is_some_and(|r| r.last_ok_at == 0 && r.last_error.is_empty());
            (
                lunad::backup::drive_backup::is_running(&state.db, id),
                pending,
            )
        };
        if !running && !pending {
            return Ok(());
        }
        if std::time::Instant::now() >= deadline {
            return Err(fail(
                "wait",
                format!("backup run for {id} did not finish within 5s"),
            ));
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}

/// Deterministic recovery-phrase keys used by the offsite tests.
pub fn phrase_keys() -> UserKeys {
    crypto::derive(&PHRASE_ENTROPY, PHRASE_LUNA_ID)
}

pub fn phrase_signer() -> Signer {
    let keys = phrase_keys();
    Signer::from_seed(keys.auth_secret)
}

/// A valid first-time `PUT /api/v1/offsite/phrase` body (24 words).
pub fn phrase_set_body(words: Option<u8>) -> Value {
    let keys = phrase_keys();
    let mut body = json!({
        "seal_public": STANDARD.encode(keys.seal_public),
        "auth_public": STANDARD.encode(keys.auth_public),
        "self_sealed": STANDARD.encode(b"tear-sealed-self-key"),
    });
    if let Some(words) = words {
        body["words"] = json!(words);
    }
    body
}

/// Base64 secret strings that must never appear in any API reply.
pub fn phrase_secret_strings() -> Vec<String> {
    let keys = phrase_keys();
    vec![
        STANDARD.encode(PHRASE_ENTROPY),
        STANDARD.encode(keys.seal_secret),
        STANDARD.encode(keys.auth_secret),
        STANDARD.encode(keys.self_key),
    ]
}

pub fn assert_no_secrets(body: &Value) -> Result<(), Failure> {
    let text = body.to_string();
    for secret in phrase_secret_strings() {
        if !secret.is_empty() && text.contains(&secret) {
            return Err(fail(
                "secret-leak",
                "a private phrase-derived secret appeared in an API reply",
            ));
        }
    }
    Ok(())
}

pub fn sign_challenge(signer: &Signer, challenge_b64: &str) -> Result<String, Failure> {
    let bytes = STANDARD
        .decode(challenge_b64)
        .map_err(|e| fail("challenge", format!("challenge is not base64: {e}")))?;
    if bytes.len() != 32 {
        return Err(fail(
            "challenge",
            format!("challenge is {} bytes, expected 32", bytes.len()),
        ));
    }
    Ok(STANDARD.encode(signer.sign("phrase-check", &bytes)))
}

pub fn request_status(reply: &Value, expected: u16, tag: &str) -> Result<(), Failure> {
    if reply["status"] != expected {
        return Err(fail(
            tag,
            format!("expected HTTP {expected}, got {}: {reply}", reply["status"]),
        ));
    }
    Ok(())
}

pub fn blake3_hex(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

pub fn seeded_host_with_docs() -> LunaHost {
    LunaHost::seeded_with_files(vec![
        ("docs/readme.txt".to_string(), b"hello backup".to_vec()),
        ("docs/notes/todo.txt".to_string(), b"buy milk".to_vec()),
    ])
}

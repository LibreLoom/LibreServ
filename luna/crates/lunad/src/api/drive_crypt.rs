//! Unlocking and locking a drive's encryption, its encryption state, and
//! changing its password.
//!
//! Thin HTTP. The work is in `drives::crypt` (`vault` and `luks`). Nothing
//! here sets encryption up or erases: turning protection on or off hands off
//! to the one format flow (`api/drive_format.rs`).
//!
//! - `GET  /api/v1/drives/{id}/encryption`: state (anyone who can see the drive)
//! - `POST /api/v1/drives/{name}/unlock {password}`: Admin; `name` is a physical
//!   device (like `sdb`). Opens the container, proves identity from the marker
//!   inside, mounts it, and adds it to Luna's registry if it is new.
//! - `POST /api/v1/drives/{name}/unlock-and-add {password}`: alias of `unlock`.
//! - `POST /api/v1/drives/{id}/lock`: Admin; closes an open container.
//! - `POST /api/v1/drives/{id}/password {current_password, new_password}`: Admin
//!
//! Unlock is Admin-only because a locked LUKS container has no known identity
//! until the password opens it: we only know it is encrypted. Wrong passwords
//! are rate limited per user and physical drive name (five tries, then a wait).
//! Only wrong passwords count.

use axum::extract::{Extension, Path, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

use crate::AppState;
use crate::api::drives::{find_device, lock_idle_device};
use crate::api::response::{json_error, json_error_code};
use crate::drives::crypt::vault::{self, LockError, UnlockError};
use crate::drives::detect::DetectedDrive;
use crate::drives::format::tools::ToolError;

type ApiError = (StatusCode, Json<serde_json::Value>);

#[derive(Serialize)]
struct EncryptionJson {
    drive_id: String,
    label: String,
    encrypted: bool,
    /// The drive is encrypted and its container is open and mounted with a
    /// verified marker.
    unlocked: bool,
    /// Whether files on the drive can be used right now. For an encrypted
    /// drive this is the same as `unlocked`; for a plain drive it is plugged in
    /// and not ejected.
    present: bool,
    /// `not_encrypted`, `disconnected`, `formatting`, or `unlocked`.
    status: &'static str,
    /// A plain drive can be protected with a password. False for a dev mock
    /// drive (a folder) or a Luna missing the programs encryption needs.
    can_protect: bool,
    /// Why `can_protect` is false, in words a person can read.
    #[serde(skip_serializing_if = "Option::is_none")]
    cant_protect_reason: Option<String>,
}

#[derive(Deserialize)]
struct PasswordBody {
    password: String,
}

impl Drop for PasswordBody {
    fn drop(&mut self) {
        self.password.zeroize();
    }
}

#[derive(Deserialize)]
struct ChangePasswordBody {
    current_password: String,
    new_password: String,
}

impl Drop for ChangePasswordBody {
    fn drop(&mut self) {
        self.current_password.zeroize();
        self.new_password.zeroize();
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/drives/{id}/encryption", get(encryption_state))
        .route("/api/v1/drives/{name}/unlock", post(unlock_physical))
        .route(
            "/api/v1/drives/{name}/unlock-and-add",
            post(unlock_physical),
        )
        .route("/api/v1/drives/{id}/lock", post(lock))
        .route("/api/v1/drives/{id}/password", post(change_password))
}

// ---------------------------------------------------------------------------
// Helpers

/// A fault inside Luna, named by the action that failed, such as "unlock this drive".
fn internal(action: &str) -> ApiError {
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        format!("Luna couldn't {action}. Try again."),
    )
}

fn unknown_drive() -> ApiError {
    json_error_code(
        StatusCode::NOT_FOUND,
        "unknown_drive",
        "Luna doesn't know this drive.",
    )
}

fn row(state: &AppState, id: &str) -> Result<crate::db::DriveRow, ApiError> {
    crate::db::with_db(
        &state.db,
        || anyhow::anyhow!("db lock poisoned"),
        |conn| crate::db::get_drive(conn, id),
    )
    .map_err(|_| internal("read this drive's details"))?
    .ok_or_else(unknown_drive)
}

fn authorize(state: &AppState, user: &crate::auth::CurrentUser, id: &str) -> Result<(), ApiError> {
    let allowed = crate::db::with_db(
        &state.db,
        || anyhow::anyhow!("db lock poisoned"),
        |conn| Ok(crate::auth::has_drive_access(user, conn, id)),
    )
    .unwrap_or(false);
    if allowed {
        Ok(())
    } else {
        Err(json_error(
            StatusCode::FORBIDDEN,
            "You don't have access to this drive.",
        ))
    }
}

fn is_formatting(state: &AppState, row: &crate::db::DriveRow) -> bool {
    state.format.running_on_device(&row.device).is_some()
        || crate::drives::format::drive_is_formatting(&row.id)
}

/// Locking and password changes are for a connected, encrypted drive that is
/// not being erased. Unlocking a physical drive does not use this: a closed
/// encrypted drive is disconnected by definition and is unlocked by its name.
fn ready(state: &AppState, row: &crate::db::DriveRow) -> Result<(), ApiError> {
    if row.state == "missing" || row.state == "ejected" {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "This drive is not connected. Plug it in, or unlock it first.",
        ));
    }
    if !row.encrypted {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "This drive isn't encrypted.",
        ));
    }
    if is_formatting(state, row) {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Luna is erasing this drive right now. Try again when it finishes.",
        ));
    }
    Ok(())
}

/// Refuse while this user is locked out of this drive (or physical name) after
/// wrong tries.
fn check_not_locked_out(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    drive: &str,
) -> Result<(), ApiError> {
    if state.unlock_guard.is_locked(&user.id, drive) {
        Err(json_error_code(
            StatusCode::TOO_MANY_REQUESTS,
            "too_many_tries",
            "Too many wrong tries. Wait a few minutes, then try again.",
        ))
    } else {
        Ok(())
    }
}

/// Count a wrong password and say so. When that was the try that locks the
/// user out, say that too.
fn wrong_password(state: &AppState, user: &crate::auth::CurrentUser, drive: &str) -> ApiError {
    let locked_out = state.unlock_guard.record_failure(&user.id, drive);
    (
        StatusCode::UNAUTHORIZED,
        Json(serde_json::json!({
            "error": if locked_out {
                "That password didn't work. Too many wrong tries, so wait a few minutes before trying again."
            } else {
                "That password didn't work."
            },
            "code": "wrong_password",
            "locked_out": locked_out,
        })),
    )
}

/// Turn a failed unlock into the response. A wrong password counts against
/// the user; nothing else does.
fn unlock_failure(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    drive: &str,
    err: UnlockError,
) -> ApiError {
    match err {
        UnlockError::WrongPassword => wrong_password(state, user, drive),
        UnlockError::NotPresent => json_error(StatusCode::BAD_REQUEST, err.to_string()),
        UnlockError::WrongDrive => {
            json_error_code(StatusCode::CONFLICT, "wrong_drive", err.to_string())
        }
        UnlockError::Other(message) => json_error(StatusCode::BAD_REQUEST, message),
    }
}

fn tool_failure(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    drive: &str,
    err: ToolError,
) -> ApiError {
    match err {
        ToolError::WrongPassword => wrong_password(state, user, drive),
        other => json_error(StatusCode::BAD_REQUEST, other.to_string()),
    }
}

/// Watch a drive that just became readable, so photos and search catch up.
fn watch(state: &AppState, id: &str, mount: &std::path::Path) {
    state.search_index.watch_mount(id, mount.to_path_buf());
    state.photos.watch_mount(id, mount.to_path_buf());
}

// ---------------------------------------------------------------------------
// State

async fn encryption_state(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
) -> Result<Json<EncryptionJson>, ApiError> {
    authorize(&state, &user, &id)?;
    let row = row(&state, &id)?;
    let formatting = is_formatting(&state, &row);
    // An encrypted drive is unlocked only when its mapper is open, its mount is
    // live, and the marker inside proves its identity. A disconnected drive
    // (or one whose container is closed) is `disconnected`, never a half-state.
    let connected_state = row.state == "as_is" || row.state == "readonly";
    let open = if !row.encrypted || formatting || !connected_state {
        false
    } else {
        let manager = state.drive_manager.clone();
        let check = row.clone();
        tokio::task::spawn_blocking(move || vault::is_open_and_mounted(&manager, &check))
            .await
            .map_err(|_| internal("read this drive's details"))?
    };
    let unlocked = row.encrypted && connected_state && !formatting && open;
    let present = if row.encrypted {
        unlocked
    } else {
        row.state != "missing" && row.state != "ejected"
    };
    let status = if !row.encrypted {
        "not_encrypted"
    } else if formatting {
        "formatting"
    } else if unlocked {
        "unlocked"
    } else {
        "disconnected"
    };
    let cant_protect_reason = if row.encrypted {
        None
    } else {
        protect_blocker(&state, &row.device).await
    };
    Ok(Json(EncryptionJson {
        can_protect: !row.encrypted && cant_protect_reason.is_none(),
        cant_protect_reason,
        drive_id: row.id,
        label: row.label,
        encrypted: row.encrypted,
        unlocked,
        present,
        status,
    }))
}

/// Why this disk can't be protected with a password, or `None` when it can:
/// a dev mock drive is a folder, and a Luna missing cryptsetup can't encrypt.
/// The UI hides "Protect with a password" and shows this instead.
pub(crate) async fn protect_blocker(state: &AppState, device: &str) -> Option<String> {
    let name = device.to_string();
    let mock = tokio::task::spawn_blocking(move || crate::drives::format::is_mock_device(&name))
        .await
        .unwrap_or(false);
    if mock {
        return Some(
            "This is a test drive made from a folder. A folder can't be protected with a password."
                .to_string(),
        );
    }
    state
        .format
        .tools()
        .missing(crate::drives::format::run::required_tools(true))
        .map(|tool| {
            crate::drives::format::run::FormatError::MissingTool(tool.to_string()).to_string()
        })
}

// ---------------------------------------------------------------------------
// Unlock (physical drive)

async fn unlock_physical(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(name): Path<String>,
    Json(body): Json<PasswordBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if user.role != "admin" {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Only an Admin can unlock this drive.",
        ));
    }
    if body.password.is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Enter this drive's password.",
        ));
    }
    let device = find_device(&name).await.ok_or_else(|| {
        json_error(
            StatusCode::NOT_FOUND,
            "Luna can't see this drive. Plug it in and try again.",
        )
    })?;
    if state.format.running_on_device(&name).is_some() {
        return Err(json_error_code(
            StatusCode::CONFLICT,
            "drive_busy",
            "Luna is erasing this drive right now. Try again when it finishes.",
        ));
    }
    let device_guard = lock_idle_device(&state, &name).await?;
    check_not_locked_out(&state, &user, &name)?;
    let st = state.clone();
    tokio::task::spawn_blocking(move || {
        // The work owns the device lock even if the request is dropped.
        let _device_guard = device_guard;
        unlock_physical_blocking(&st, &user, &device, &name, &body.password)
    })
    .await
    .map_err(|_| internal("unlock this drive"))?
}

/// Blocking body of physical unlock; called with the device lock held.
///
/// Identity is read first by opening a temporary mapper with the password and
/// reading the marker inside, then closing that mapper. Only then do we know
/// the drive's id (and therefore whether Luna already knows it): a kernel name
/// never binds a closed LUKS stick to a remembered row.
fn unlock_physical_blocking(
    st: &AppState,
    user: &crate::auth::CurrentUser,
    device: &DetectedDrive,
    name: &str,
    password: &str,
) -> Result<Json<serde_json::Value>, ApiError> {
    let partition = vault::luks_partition(&st.drive_manager, &device.name)
        .map_err(|e| json_error(StatusCode::BAD_REQUEST, e.to_string()))?;
    let marker = vault::inspect_identity(&st.drive_manager, &partition, password)
        .map_err(|e| unlock_failure(st, user, name, e))?;
    let id = marker.id.clone();
    let drive_guard = st.db.drive_lock(&id).try_lock_owned().map_err(|_| {
        json_error_code(
            StatusCode::CONFLICT,
            "drive_busy",
            "Luna is already working on this drive. Wait until it finishes.",
        )
    })?;
    let _closing = st.drive_manager.begin_closing(&id);
    let existing = crate::db::with_db(
        &st.db,
        || anyhow::anyhow!("db lock poisoned"),
        |conn| crate::db::get_drive(conn, &id),
    )
    .map_err(|_| internal("unlock this drive"))?;
    if let Some(known) = &existing
        && !known.encrypted
    {
        return Err(json_error(
            StatusCode::CONFLICT,
            "A drive with this identity is already added without a password.",
        ));
    }
    let mount = vault::unlock_drive(&st.drive_manager, &id, &device.name, password)
        .map_err(|e| unlock_failure(st, user, name, e))?;
    let label = existing
        .as_ref()
        .map(|k| k.label.trim())
        .filter(|l| !l.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            let m = marker.label.trim();
            if m.is_empty() {
                "Encrypted drive".to_string()
            } else {
                m.to_string()
            }
        });
    let mount_str = mount.to_string_lossy().into_owned();
    let registered = crate::db::with_db(
        &st.db,
        || anyhow::anyhow!("db lock poisoned"),
        |conn| {
            let tx = conn.unchecked_transaction()?;
            crate::db::upsert_drive(&tx, &id, &label, "as_is", "ext4", &device.name, &mount_str)?;
            crate::db::set_drive_encrypted(&tx, &id, true)?;
            vault::record_unlocked(&tx, &id, &mount_str)?;
            // Ensure the device name reflects where this stick is plugged in
            // now, even if the remembered row had an old kernel name.
            crate::db::update_drive_placement(&tx, &id, &device.name, Some(&mount_str), "as_is")?;
            tx.commit()?;
            Ok(())
        },
    );
    if registered.is_err() {
        // Never leave it open when the registry doesn't say so.
        let stub = crate::db::DriveRow {
            id: id.clone(),
            label: label.clone(),
            state: "as_is".into(),
            fs_type: "ext4".into(),
            device: device.name.clone(),
            mount_point: mount_str.clone(),
            encrypted: true,
        };
        vault::close_for_lock(&st.drive_manager, &stub);
        return Err(internal("unlock this drive"));
    }
    drop(drive_guard);
    st.unlock_guard.clear_success(&user.id, name);
    st.ram_cache.drop_drive(&id);
    watch(st, &id, &mount);
    Ok(Json(serde_json::json!({
        "ok": true,
        "drive_id": id,
        "label": label,
        "added": existing.is_none(),
    })))
}

// ---------------------------------------------------------------------------
// Lock

async fn lock(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if user.role != "admin" {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Only an Admin can lock this drive.",
        ));
    }
    authorize(&state, &user, &id)?;
    let first = row(&state, &id)?;
    if !first.encrypted {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "This drive isn't encrypted.",
        ));
    }
    if is_formatting(&state, &first) {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Luna is erasing this drive right now. Try again when it finishes.",
        ));
    }
    let device_guard = lock_idle_device(&state, &first.device).await?;
    let drive_guard = state.db.drive_lock(&id).try_lock_owned().map_err(|_| {
        json_error_code(
            StatusCode::CONFLICT,
            "drive_busy",
            "Luna is already working on this drive. Wait until it finishes.",
        )
    })?;
    let closing = state.drive_manager.begin_closing(&id);
    let row = row(&state, &id)?;
    if !row.encrypted {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "This drive isn't encrypted.",
        ));
    }
    if is_formatting(&state, &row) {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Luna is erasing this drive right now. Try again when it finishes.",
        ));
    }
    let st = state.clone();
    tokio::task::spawn_blocking(move || {
        let _device_guard = device_guard;
        let _drive_guard = drive_guard;
        let _closing = closing;
        if !st.drive_manager.luks().is_open(&id) {
            // Already closed and unmounted: idempotent success.
            crate::db::with_db(
                &st.db,
                || anyhow::anyhow!("db lock poisoned"),
                |conn| vault::mark_disconnected(conn, &id),
            )
            .map_err(|_| internal("lock this drive"))?;
            return Ok(Json(serde_json::json!({ "ok": true })));
        }
        vault::lock_drive(&st, &id).map_err(|e| match e {
            LockError::Busy(message) => {
                json_error_code(StatusCode::CONFLICT, "drive_busy", message)
            }
            LockError::Other(message) => json_error(StatusCode::BAD_REQUEST, message),
        })?;
        Ok(Json(serde_json::json!({ "ok": true })))
    })
    .await
    .map_err(|_| internal("lock this drive"))?
}

// ---------------------------------------------------------------------------
// Change password

async fn change_password(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Json(body): Json<ChangePasswordBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if user.role != "admin" {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Only an Admin can change this drive's password.",
        ));
    }
    if body.current_password.is_empty() || body.new_password.is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Enter the current and the new password.",
        ));
    }
    let first = row(&state, &id)?;
    ready(&state, &first)?;
    let device_guard = lock_idle_device(&state, &first.device).await?;
    let drive_guard = state.db.drive_lock(&id).try_lock_owned().map_err(|_| {
        json_error_code(
            StatusCode::CONFLICT,
            "drive_busy",
            "Luna is already working on this drive. Wait until it finishes.",
        )
    })?;
    let closing = state.drive_manager.begin_closing(&id);
    let row = row(&state, &id)?;
    ready(&state, &row)?;
    check_not_locked_out(&state, &user, &id)?;
    let st = state.clone();
    tokio::task::spawn_blocking(move || {
        let _device_guard = device_guard;
        let _drive_guard = drive_guard;
        let _closing = closing;
        let partition = vault::luks_partition(&st.drive_manager, &row.device)
            .map_err(|e| json_error(StatusCode::BAD_REQUEST, e.to_string()))?;
        st.drive_manager
            .luks()
            .change_password(&partition, &body.current_password, &body.new_password)
            .map_err(|e| tool_failure(&st, &user, &id, e))?;
        st.unlock_guard.clear_success(&user.id, &id);
        Ok(Json(serde_json::json!({"ok": true})))
    })
    .await
    .map_err(|_| internal("change this drive's password"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use crate::drives::DriveManager;
    use crate::drives::crypt::luks::{Luks, MockLuks};
    use crate::drives::format::tools::MockTools;
    use crate::drives::fsprobe::{FsInfo, MockFsProbe};
    use crate::drives::mount::{MockMounter, Mounter};
    use axum::body::Body;
    use axum::http::Request;
    use serde_json::{Value, json};
    use std::path::Path;
    use std::sync::{Arc, Mutex};
    use tower::ServiceExt;

    /// A mock mounter that puts a marker on the filesystem as it is mounted,
    /// the way an already-set-up encrypted filesystem behaves when its
    /// container is opened and mounted. `inner` is shared with tests that need
    /// to drive unmount failures.
    struct MarkerMounter {
        inner: Arc<MockMounter>,
        marker: Mutex<Option<luna_core::marker::Marker>>,
    }

    impl MarkerMounter {
        fn ensure_marker(&self, target: &Path) -> anyhow::Result<()> {
            if let Some(marker) = self.marker.lock().unwrap().clone()
                && luna_core::marker::find_markers(target).is_empty()
            {
                let prefix = luna_core::marker::pick_prefix(target)?;
                luna_core::marker::write_marker(target, &marker, &prefix)?;
            }
            Ok(())
        }
    }

    impl Mounter for MarkerMounter {
        fn mount(&self, device: &str, target: &Path, read_only: bool) -> anyhow::Result<()> {
            self.inner.mount(device, target, read_only)?;
            self.ensure_marker(target)
        }
        fn is_mounted(&self, target: &Path) -> bool {
            self.inner.is_mounted(target)
        }
        fn unmount(&self, target: &Path) -> anyhow::Result<()> {
            self.inner.unmount(target)
        }
        fn detach_stale(&self, target: &Path) -> anyhow::Result<()> {
            self.inner.detach_stale(target)
        }
        fn remount(&self, target: &Path, read_only: bool) -> anyhow::Result<()> {
            self.inner.remount(target, read_only)
        }
    }

    struct Harness {
        id: String,
        _dir: tempfile::TempDir,
        state: AppState,
        mounter: Arc<MockMounter>,
        marker_mounter: Arc<MarkerMounter>,
        luks: Arc<MockLuks>,
        admin: String,
        member: String,
        admin_user: crate::auth::CurrentUser,
        member_user: crate::auth::CurrentUser,
    }

    fn detected(name: &str) -> DetectedDrive {
        DetectedDrive {
            name: name.into(),
            model: "Stick".into(),
            size_bytes: 1 << 30,
            removable: true,
            usb: true,
            mount_point: None,
            fs_type: None,
            mount_readonly: false,
            diskseq: None,
        }
    }

    fn luks_part(name: &str) -> FsInfo {
        FsInfo {
            name: name.into(),
            fs_type: "crypto_LUKS".into(),
            label: String::new(),
            size_bytes: 1 << 30,
        }
    }

    /// One remembered encrypted drive `id` (disconnected on disk `sdb`), an
    /// Admin and a Member with read access to it. The container's password is
    /// `correct-horse-1`.
    fn harness() -> Harness {
        let id = uuid::Uuid::new_v4().to_string();
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        let mounter = Arc::new(MockMounter::default());
        let marker_mounter = Arc::new(MarkerMounter {
            inner: mounter.clone(),
            marker: Mutex::new(Some(luna_core::marker::Marker::new(&id, "Photos"))),
        });
        let luks = Arc::new(MockLuks::default());
        *luks.password.lock().unwrap() = Some("correct-horse-1".into());
        let probe = MockFsProbe::default();
        probe
            .disks
            .lock()
            .unwrap()
            .insert("sdb".into(), vec![luks_part("sdb1")]);
        probe
            .disks
            .lock()
            .unwrap()
            .insert("sdc".into(), vec![luks_part("sdc1")]);
        let manager = Arc::new(
            DriveManager::new_with_probe(marker_mounter.clone(), dir.path(), Arc::new(probe))
                .with_luks(luks.clone()),
        );
        let mut state = AppState::new(conn, manager, dir.path());
        let mut service = crate::drives::format::FormatService::new(Arc::new(MockTools::default()));
        service.mock_step = std::time::Duration::ZERO;
        service.busy_retry = std::time::Duration::ZERO;
        state.format = Arc::new(service);
        {
            let conn = state.db.lock().unwrap();
            db::upsert_drive(&conn, &id, "Photos", "missing", "ext4", "sdb", "").unwrap();
            db::set_drive_encrypted(&conn, &id, true).unwrap();
        }
        let admin = state
            .auth
            .register("Max", "Max", "hunter22hunter1", "admin")
            .unwrap();
        let member = state
            .auth
            .register("Jamie", "Jamie", "hunter22hunter1", "user")
            .unwrap();
        let admin_user = crate::auth::CurrentUser {
            id: admin.id.clone(),
            username: admin.username.clone(),
            role: admin.role.clone(),
        };
        let member_user = crate::auth::CurrentUser {
            id: member.id.clone(),
            username: member.username.clone(),
            role: member.role.clone(),
        };
        {
            let conn = state.db.lock().unwrap();
            db::insert_access_member(
                &conn,
                &db::AccessMemberRow {
                    id: "m1".into(),
                    subject_kind: crate::access::KIND_PATH.into(),
                    drive_id: id.clone(),
                    path: String::new(),
                    album_id: String::new(),
                    user_id: member.id.clone(),
                    caps: crate::access::CAP_VIEW,
                    created_by: admin.id.clone(),
                },
            )
            .unwrap();
        }
        Harness {
            id,
            admin: state.auth.issue_device_token(&admin).unwrap(),
            member: state.auth.issue_device_token(&member).unwrap(),
            _dir: dir,
            state,
            mounter,
            marker_mounter,
            luks,
            admin_user,
            member_user,
        }
    }

    async fn call(
        h: &Harness,
        method: &str,
        uri: &str,
        body: Option<Value>,
        token: &str,
    ) -> (StatusCode, Value) {
        let router = axum::Router::new()
            .merge(super::router())
            .layer(axum::middleware::from_fn_with_state(
                h.state.clone(),
                crate::auth::guard,
            ))
            .with_state(h.state.clone());
        let mut req = Request::builder()
            .method(method)
            .uri(uri)
            .header("Authorization", format!("Bearer {token}"));
        let body = match body {
            Some(v) => {
                req = req.header("Content-Type", "application/json");
                Body::from(v.to_string())
            }
            None => Body::empty(),
        };
        let response = router.oneshot(req.body(body).unwrap()).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    impl Harness {
        fn uri(&self, tail: &str) -> String {
            format!("/api/v1/drives/{}/{tail}", self.id)
        }

        fn unlock(&self, disk: &str, password: &str) -> Result<Json<Value>, ApiError> {
            unlock_physical_blocking(
                &self.state,
                &self.admin_user,
                &detected(disk),
                disk,
                password,
            )
        }

        fn unlock_ok(&self, disk: &str) -> Value {
            self.unlock(disk, "correct-horse-1")
                .map(|j| j.0)
                .unwrap_or_else(|(s, e)| panic!("unlock failed ({s}): {}", e.0))
        }
    }

    fn drive(h: &Harness) -> Option<db::DriveRow> {
        db::get_drive(&h.state.db.lock().unwrap(), &h.id).unwrap()
    }

    fn unlock_body(password: &str) -> Option<Value> {
        Some(json!({ "password": password }))
    }

    #[tokio::test]
    async fn a_disconnected_encrypted_drive_reports_disconnected_not_unlocked() {
        let h = harness();
        let (status, body) = call(&h, "GET", &h.uri("encryption"), None, &h.admin).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["encrypted"], true);
        assert_eq!(body["status"], "disconnected");
        assert_eq!(body["unlocked"], false);
        assert_eq!(body["present"], false);
        assert!(
            body.get("locked").is_none(),
            "encryption state has no locked"
        );
    }

    #[tokio::test]
    async fn an_unlocked_drive_reports_unlocked_and_formatting_reports_formatting() {
        let h = harness();
        let got = h.unlock_ok("sdb");
        assert_eq!(got["ok"], true);
        let (_, body) = call(&h, "GET", &h.uri("encryption"), None, &h.admin).await;
        assert_eq!(body["status"], "unlocked");
        assert_eq!(body["unlocked"], true);
        assert_eq!(body["present"], true);

        let run = h.state.format.begin_run("sdb", Some(h.id.clone()), true);
        let (_, body) = call(&h, "GET", &h.uri("encryption"), None, &h.admin).await;
        assert_eq!(body["status"], "formatting");
        assert_eq!(body["unlocked"], false);
        run.finish_ok(&h.id);
    }

    #[tokio::test]
    async fn plain_drive_encryption_state_is_not_encrypted_and_can_protect() {
        let h = harness();
        {
            let conn = h.state.db.lock().unwrap();
            db::upsert_drive(
                &conn,
                "plain",
                "Stick",
                "as_is",
                "exfat",
                "sdc",
                "/mnt/plain",
            )
            .unwrap();
        }
        let (status, body) =
            call(&h, "GET", "/api/v1/drives/plain/encryption", None, &h.admin).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["status"], "not_encrypted");
        assert_eq!(body["unlocked"], false);
        assert_eq!(body["present"], true);
        assert_eq!(body["can_protect"], true);
    }

    #[tokio::test]
    async fn physical_unlock_of_an_unregistered_stick_creates_row_from_marker_id() {
        let h = harness();
        let fresh_id = uuid::Uuid::new_v4().to_string();
        {
            let conn = h.state.db.lock().unwrap();
            db::delete_drive_cascade(&conn, &h.id).unwrap();
        }
        *h.marker_mounter.marker.lock().unwrap() =
            Some(luna_core::marker::Marker::new(&fresh_id, "Holiday"));
        let got = h.unlock_ok("sdb");
        assert_eq!(got["drive_id"], fresh_id, "row id comes from marker.id");
        assert_eq!(got["label"], "Holiday");
        assert_eq!(got["added"], true);

        let row = db::get_drive(&h.state.db.lock().unwrap(), &fresh_id)
            .unwrap()
            .unwrap();
        assert_eq!(row.label, "Holiday");
        assert_eq!(row.state, "as_is");
        assert_eq!(row.fs_type, "ext4");
        assert_eq!(row.device, "sdb");
        assert!(row.encrypted);
        assert_eq!(
            row.mount_point,
            h.state
                .drive_manager
                .adopted_mount_point(&fresh_id)
                .to_string_lossy()
        );
        assert!(h.luks.is_open(&fresh_id));
        assert!(h.state.drive_manager.mount_is_live(&row.mount_point));

        // Unlocking the same stick again is not a new add.
        let again = h.unlock_ok("sdb");
        assert_eq!(again["added"], false);
        assert_eq!(
            db::list_drives(&h.state.db.lock().unwrap()).unwrap().len(),
            1
        );
    }

    #[tokio::test]
    async fn registered_stick_now_at_a_new_kernel_name_mounts_and_updates_device() {
        let h = harness();
        h.unlock_ok("sdb");
        assert_eq!(drive(&h).unwrap().device, "sdb");
        vault::lock_drive(&h.state, &h.id).unwrap();
        assert_eq!(drive(&h).unwrap().state, "missing");

        // The same stick (same marker id, password) is plugged back in as sdc.
        let got = h.unlock_ok("sdc");
        assert_eq!(got["added"], false);
        let row = drive(&h).unwrap();
        assert_eq!(row.device, "sdc");
        assert_eq!(row.state, "as_is");
        assert_eq!(
            row.mount_point,
            h.state
                .drive_manager
                .adopted_mount_point(&h.id)
                .to_string_lossy()
        );
        assert!(h.luks.is_open(&h.id));
        let (_, body) = call(&h, "GET", &h.uri("encryption"), None, &h.admin).await;
        assert_eq!(body["status"], "unlocked");
    }

    #[tokio::test]
    async fn a_wrong_password_matches_nothing_and_creates_no_row() {
        let h = harness();
        let err = h.unlock("sdb", "wrong-pw").unwrap_err();
        assert_eq!(err.0, StatusCode::UNAUTHORIZED);
        assert_eq!(err.1.0["code"], "wrong_password");
        let row = drive(&h).unwrap();
        assert_eq!(row.state, "missing");
        assert!(row.mount_point.is_empty());
        assert!(row.label == "Photos");
        assert!(
            h.luks.open.lock().unwrap().is_empty(),
            "no mapper left open"
        );

        // With no remembered row either, a wrong password matches nothing.
        let h2 = harness();
        {
            let conn = h2.state.db.lock().unwrap();
            db::delete_drive_cascade(&conn, &h2.id).unwrap();
        }
        assert!(h2.unlock("sdb", "wrong-pw").is_err());
        assert!(
            db::list_drives(&h2.state.db.lock().unwrap())
                .unwrap()
                .is_empty()
        );
        assert!(h2.luks.open.lock().unwrap().is_empty());
    }

    #[test]
    fn an_encrypted_drive_without_a_luna_marker_is_not_counted_as_a_wrong_password() {
        let h = harness();
        *h.marker_mounter.marker.lock().unwrap() = None;
        let partition = vault::luks_partition(&h.state.drive_manager, "sdb").unwrap();
        for _ in 0..6 {
            let err =
                vault::inspect_identity(&h.state.drive_manager, &partition, "correct-horse-1")
                    .unwrap_err();
            assert!(matches!(err, UnlockError::Other(_)));
            assert_eq!(
                err.to_string(),
                "This encrypted drive doesn't have a Luna identity inside it. Erase it to set it up here."
            );
            let (status, _) = super::unlock_failure(&h.state, &h.admin_user, "sdb", err);
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert!(!h.state.unlock_guard.is_locked(&h.admin_user.id, "sdb"));
        }
    }

    #[tokio::test]
    async fn physical_unlock_routes_are_admin_only_and_validate_input() {
        let h = harness();
        for tail in ["unlock", "unlock-and-add"] {
            let (status, body) = call(
                &h,
                "POST",
                &format!("/api/v1/drives/sdb/{tail}"),
                unlock_body("correct-horse-1"),
                &h.member,
            )
            .await;
            assert_eq!(status, StatusCode::FORBIDDEN);
            assert_eq!(body["error"], "Only an Admin can unlock this drive.");

            let (status, body) = call(
                &h,
                "POST",
                &format!("/api/v1/drives/sdb/{tail}"),
                unlock_body(""),
                &h.admin,
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(body["error"], "Enter this drive's password.");
        }
        // Not plugged in.
        let (status, body) = call(
            &h,
            "POST",
            "/api/v1/drives/sdnothere/unlock",
            unlock_body("x"),
            &h.admin,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(
            body["error"],
            "Luna can't see this drive. Plug it in and try again."
        );
        assert_eq!(h.luks.count("open"), 0);
        // The old id-keyed unlock route is gone.
        let (status, _) = call(
            &h,
            "POST",
            &h.uri("unlock"),
            unlock_body("correct-horse-1"),
            &h.admin,
        )
        .await;
        assert_ne!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn five_wrong_physical_unlock_tries_lock_out_that_user_and_device_name_only() {
        let h = harness();
        let name = "sdb";
        for tries in 1..=5 {
            check_not_locked_out(&h.state, &h.admin_user, name).unwrap();
            let err = h.unlock(name, "nope").unwrap_err();
            assert_eq!(err.0, StatusCode::UNAUTHORIZED);
            assert_eq!(err.1.0["code"], "wrong_password");
            assert_eq!(err.1.0["locked_out"], tries == 5);
        }
        let (status, body) = check_not_locked_out(&h.state, &h.admin_user, name).unwrap_err();
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(body.0["code"], "too_many_tries");
        assert_eq!(drive(&h).unwrap().state, "missing");

        // Another person, or this person on another physical device, is not
        // locked out by these tries.
        check_not_locked_out(&h.state, &h.member_user, name).unwrap();
        check_not_locked_out(&h.state, &h.admin_user, "sdc").unwrap();
        assert!(
            unlock_physical_blocking(
                &h.state,
                &h.member_user,
                &detected(name),
                name,
                "correct-horse-1",
            )
            .is_ok()
        );
    }

    #[test]
    fn wrong_tries_cleared_by_a_success_do_not_lock_anyone_out() {
        let h = harness();
        for _ in 0..4 {
            assert!(h.unlock("sdb", "nope").is_err());
        }
        assert!(h.unlock("sdb", "correct-horse-1").is_ok());
        for _ in 0..4 {
            let err = h.unlock("sdb", "nope").unwrap_err();
            assert_eq!(err.1.0["locked_out"], false);
        }
        check_not_locked_out(&h.state, &h.admin_user, "sdb").unwrap();
    }

    #[tokio::test]
    async fn lock_is_admin_only_closes_and_disconnects_idempotently() {
        let h = harness();
        h.unlock_ok("sdb");
        let (status, _) = call(&h, "POST", &h.uri("lock"), None, &h.member).await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let (status, body) = call(&h, "POST", &h.uri("lock"), None, &h.admin).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["ok"], true);
        assert!(!h.luks.is_open(&h.id));
        let row = drive(&h).unwrap();
        assert_eq!(row.state, "missing");
        assert!(row.mount_point.is_empty());

        // Locking again is a no-op that succeeds.
        let (status, body) = call(&h, "POST", &h.uri("lock"), None, &h.admin).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], true);

        let (_, body) = call(&h, "GET", &h.uri("encryption"), None, &h.admin).await;
        assert_eq!(body["status"], "disconnected");
        assert_eq!(body["unlocked"], false);
    }

    #[tokio::test]
    async fn a_busy_drive_refuses_to_lock_and_stays_open() {
        let h = harness();
        h.unlock_ok("sdb");
        *h.mounter.busy_unmounts.lock().unwrap() = 1000;
        let (status, body) = call(&h, "POST", &h.uri("lock"), None, &h.admin).await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "drive_busy");
        assert!(h.luks.is_open(&h.id));
        let row = drive(&h).unwrap();
        assert_eq!(row.state, "as_is");
        assert!(!row.mount_point.is_empty());
    }

    #[tokio::test]
    async fn only_an_admin_changes_the_password_and_it_needs_the_current_one() {
        let h = harness();
        // Disconnected drive: refused with plain words before any password try.
        let (status, body) = call(
            &h,
            "POST",
            &h.uri("password"),
            Some(
                json!({"current_password": "correct-horse-1", "new_password": "brand-new-pass-2"}),
            ),
            &h.admin,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(
            body["error"],
            "This drive is not connected. Plug it in, or unlock it first."
        );
        assert_eq!(h.luks.count("change_password"), 0);

        h.unlock_ok("sdb");
        let uri = h.uri("password");
        let body =
            json!({"current_password": "correct-horse-1", "new_password": "brand-new-pass-2"});
        let (status, _) = call(&h, "POST", &uri, Some(body.clone()), &h.member).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(h.luks.count("change_password"), 0);

        let wrong = json!({"current_password": "guess", "new_password": "brand-new-pass-2"});
        let (status, got) = call(&h, "POST", &uri, Some(wrong), &h.admin).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(got["code"], "wrong_password");

        let empty = json!({"current_password": "correct-horse-1", "new_password": ""});
        let (status, _) = call(&h, "POST", &uri, Some(empty), &h.admin).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (status, _) = call(&h, "POST", &uri, Some(body), &h.admin).await;
        assert_eq!(status, StatusCode::OK);
        assert!(h.luks.open("/dev/sdb1", "x", "correct-horse-1").is_err());
        assert!(h.luks.open("/dev/sdb1", "x", "brand-new-pass-2").is_ok());

        // A plain drive is not encrypted.
        {
            let conn = h.state.db.lock().unwrap();
            db::upsert_drive(&conn, "plain", "Stick", "as_is", "exfat", "sdc", "/mnt/p").unwrap();
        }
        let (status, body) = call(
            &h,
            "POST",
            "/api/v1/drives/plain/password",
            Some(json!({"current_password": "a", "new_password": "b"})),
            &h.admin,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"], "This drive isn't encrypted.");
    }
}

use std::path::PathBuf;

use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::AppState;
use crate::api::response::{json_error, json_error_code};

#[derive(Serialize)]
struct DriveJson {
    id: String,
    label: String,
    state: String,
    fs_type: String,
    device: String,
    mount_point: String,
    /// False when Luna can't open the drive: its Luna mount is missing, so
    /// files and free space aren't available. Members get it too.
    mounted: bool,
    /// The requesting user can write somewhere on this drive (a grant) —
    /// drag-and-drop targets only offer writable roots.
    writable: bool,
    /// The requesting user's capabilities on the drive root, server-stamped.
    caps: String,
    /// The drive is encrypted (a password protects its files).
    encrypted: bool,
    /// The drive is being erased right now. Sent only while true, so a UI treats
    /// a missing key as false.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    formatting: bool,
    /// The erase in progress, for an Admin whose page was refreshed mid-run.
    #[serde(skip_serializing_if = "Option::is_none")]
    format_id: Option<String>,
    /// Optional inline summary requested via `?include=summary`.
    #[serde(skip_serializing_if = "Option::is_none")]
    summary: Option<DriveSummaryJson>,
    /// Optional inline cached health requested via `?include=health` (Admin only).
    #[serde(skip_serializing_if = "Option::is_none")]
    health: Option<crate::drives::smart::DriveHealth>,
}

#[derive(Deserialize, Default)]
struct ListDrivesQuery {
    #[serde(default)]
    include: Option<String>,
}

#[derive(Serialize)]
struct DetectedDriveJson {
    name: String,
    model: String,
    size_bytes: u64,
    removable: bool,
    usb: bool,
    mount_point: Option<String>,
    fs_type: Option<String>,
    /// The drive holds a LUKS container: its files are behind a password,
    /// whether or not Luna has registered it yet.
    encrypted: bool,
    /// The physical drive holds a closed encrypted container right now: it
    /// needs its password before its contents can be unlocked and added.
    locked: bool,
    /// The system mounted it read-only (e.g. a locked SD card).
    read_only: bool,
    /// The drive is being erased right now. Sent only while true.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    formatting: bool,
    /// The erase in progress, so a refreshed page can find it again.
    #[serde(skip_serializing_if = "Option::is_none")]
    format_id: Option<String>,
}

#[derive(Serialize)]
struct InspectEntryJson {
    name: String,
    /// `"folder"` or `"file"`.
    kind: String,
}

/// What's on a not-yet-added drive, for the card on the Files page.
#[derive(Serialize)]
struct PeekJson {
    readable: bool,
    /// The drive is protected with a password, so Luna can't list its files
    /// without unlocking it.
    encrypted: bool,
    fs_type: Option<String>,
    /// The drive was set up by a Luna before.
    has_marker: bool,
    /// Blank, damaged, another system's format, or installer media.
    needs_setup: bool,
    folders: u64,
    files: u64,
    /// A few non-hidden top-level names (folders first).
    sample: Vec<InspectEntryJson>,
}

#[derive(Serialize)]
struct InspectionJson {
    device: String,
    model: String,
    fs_type: Option<String>,
    mount_point: String,
    mounted_by_luna: bool,
    has_marker: bool,
    folders: u64,
    files: u64,
    unreadable: u64,
    /// Non-hidden top-level names (folders first), for the Add-drive preview.
    entries: Vec<InspectEntryJson>,
    needs_setup: bool,
    readable: bool,
    writable: bool,
    /// The drive is protected with a password, so Luna can't list its files
    /// without unlocking it.
    encrypted: bool,
    /// Erasing it with a password is possible (see `drive_crypt::protect_blocker`).
    can_protect: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    cant_protect_reason: Option<String>,
}

/// Home snapshot for one adopted drive. Space is `statvfs`;
/// folder/file counts and shortcuts are top-level only (no tree walk).
#[derive(Serialize)]
struct DriveSummaryJson {
    id: String,
    mounted: bool,
    total_bytes: Option<u64>,
    free_bytes: Option<u64>,
    used_bytes: Option<u64>,
    folders: Option<u64>,
    files: Option<u64>,
    /// Top-level folder names (or grant paths) for quick links into the drive.
    shortcuts: Vec<String>,
}

#[derive(Deserialize)]
struct AdoptBody {
    label: String,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/drives", get(list))
        .route("/api/v1/drives/detected", get(detected))
        .route("/api/v1/drives/{name}/inspect", post(inspect))
        .route("/api/v1/drives/{name}/adopt", post(adopt))
        .route("/api/v1/drives/{name}/peek", get(peek))
        .route("/api/v1/drives/{name}/release", post(release))
        .route("/api/v1/drives/{id}/eject", post(eject))
        .route("/api/v1/drives/{id}/remove", post(remove))
        .route("/api/v1/drives/{id}/rescan", post(rescan))
        .route("/api/v1/drives/{id}/health", get(drive_health))
        .route("/api/v1/drives/{id}/summary", get(drive_summary))
}

/// Compute per-drive summary access rules (`can_list_root`, `grant_shortcuts`,
/// `can_see_space`) from the caller's access rows.
fn summary_access_for_drive(
    user: &crate::auth::CurrentUser,
    conn: &rusqlite::Connection,
    access_rows: &[crate::db::AccessMemberRow],
    id: &str,
) -> (bool, Vec<String>, bool) {
    let can_list_root = crate::auth::has_cap(user, conn, id, "", crate::access::CAP_VIEW);
    let grant_shortcuts = if can_list_root {
        Vec::new()
    } else {
        access_rows
            .iter()
            .filter(|r| {
                r.subject_kind == crate::access::KIND_PATH
                    && r.drive_id == id
                    && !r.path.is_empty()
                    && r.caps & crate::access::CAP_VIEW != 0
            })
            .map(|r| r.path.clone())
            .take(6)
            .collect()
    };
    // Space stats are a drive-level read: any view-bearing grant on this
    // drive (whole drive, a folder, or a file) earns the readout. Upload-only
    // members get nothing (capacity is drive metadata, not something their
    // write access needs).
    let can_see_space = user.role == "admin"
        || can_list_root
        || access_rows.iter().any(|r| {
            r.subject_kind == crate::access::KIND_PATH
                && r.drive_id == id
                && r.caps & crate::access::CAP_VIEW != 0
        });
    (can_list_root, grant_shortcuts, can_see_space)
}

struct DriveIncludePlan {
    index: usize,
    id: String,
    mount_point: String,
    device: String,
    can_list_root: bool,
    grant_shortcuts: Vec<String>,
    can_see_space: bool,
}

async fn list(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Query(query): Query<ListDrivesQuery>,
) -> Result<Json<Vec<DriveJson>>, (StatusCode, Json<serde_json::Value>)> {
    let mut include_summary = false;
    let mut include_health = false;
    if let Some(raw) = query.include.as_deref() {
        for part in raw.split(',') {
            match part.trim() {
                "summary" => include_summary = true,
                "health" => include_health = true,
                _ => {}
            }
        }
    }
    let rows = crate::db::with_db(
        &state.db,
        || anyhow::anyhow!("db lock poisoned"),
        crate::db::list_drives,
    )
    .map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't list your drives. Try again.",
        )
    })?;
    let admin = user.role == "admin";
    let want_health = include_health && admin;
    let (mut drives, include_plans) = {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't reach your drives right now. Try again.",
            )
        })?;
        let access_rows = if include_summary {
            crate::db::list_access_members_for_user(&conn, &user.id).unwrap_or_default()
        } else {
            Vec::new()
        };
        let mut out = Vec::new();
        let mut plans = Vec::new();
        for d in rows
            .into_iter()
            .filter(|d| admin || crate::auth::has_drive_access(&user, &conn, &d.id))
        {
            let id = d.id.clone();
            let raw_mount_point = d.mount_point.clone();
            let raw_device = d.device.clone();
            let mut json: DriveJson = d.into();
            // A disconnected drive has no live mount: its files and free
            // space aren't available.
            json.mounted =
                state.drive_manager.mount_is_live(&json.mount_point) && json.state != "missing";
            let ready_mounted = (json.state == "as_is" || json.state == "readonly")
                && json.mounted
                && !raw_mount_point.is_empty();
            let run = state.format.running_on_device(&json.device);
            json.formatting = run.is_some() || crate::drives::format::drive_is_formatting(&id);
            if admin {
                json.format_id = run.map(|r| r.id);
            }
            json.writable = admin || crate::auth::has_write_on_drive(&user, &conn, &id);
            json.caps =
                crate::access::caps_to_str(crate::auth::caps_on_path(&user, &conn, &id, ""));
            // Device node and OS mount path are server plumbing.
            if !admin {
                json.mount_point = String::new();
                json.device = String::new();
            }
            let index = out.len();
            if ready_mounted && !json.formatting && (include_summary || want_health) {
                let (can_list_root, grant_shortcuts, can_see_space) = if include_summary {
                    summary_access_for_drive(&user, &conn, &access_rows, &id)
                } else {
                    (false, Vec::new(), false)
                };
                plans.push(DriveIncludePlan {
                    index,
                    id,
                    mount_point: raw_mount_point,
                    device: raw_device,
                    can_list_root,
                    grant_shortcuts,
                    can_see_space,
                });
            }
            out.push(json);
        }
        (out, plans)
    };

    if !include_plans.is_empty() {
        let st = state.clone();
        let u = user.clone();
        let computed = tokio::task::spawn_blocking(move || {
            include_plans
                .into_iter()
                .map(|plan| {
                    let summary = if include_summary {
                        let root = PathBuf::from(&plan.mount_point);
                        let space = if plan.can_see_space {
                            crate::drives::summary::disk_space(&root)
                        } else {
                            None
                        };
                        let root_info = if plan.can_list_root {
                            crate::api::files::root_summary(&st, &u, &plan.id).ok().map(
                                |(folders, files, shortcuts)| {
                                    (Some(folders), Some(files), shortcuts)
                                },
                            )
                        } else {
                            Some((None, None, plan.grant_shortcuts))
                        };
                        root_info.map(|(folders, files, shortcuts)| DriveSummaryJson {
                            id: plan.id.clone(),
                            mounted: true,
                            total_bytes: space.as_ref().map(|s| s.total_bytes),
                            free_bytes: space.as_ref().map(|s| s.free_bytes),
                            used_bytes: space.as_ref().map(|s| s.used_bytes),
                            folders,
                            files,
                            shortcuts,
                        })
                    } else {
                        None
                    };
                    let health = if want_health {
                        crate::drives::smart::read_cached(&plan.device)
                    } else {
                        None
                    };
                    (plan.index, summary, health)
                })
                .collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default();
        for (index, summary, health) in computed {
            if let Some(drive) = drives.get_mut(index) {
                drive.summary = summary;
                drive.health = health;
            }
        }
    }

    Ok(Json(drives))
}

async fn detected(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
) -> Result<Json<Vec<DetectedDriveJson>>, (StatusCode, Json<serde_json::Value>)> {
    require_admin(user)?;
    // Sysfs + mock-dir scanning touches the filesystem — off the async worker.
    let drives = tokio::task::spawn_blocking(|| {
        let mounts = std::fs::read_to_string("/proc/mounts").unwrap_or_default();
        crate::drives::detect::scan_with_dev_mocks(std::path::Path::new("/sys/block"), &mounts)
    })
    .await
    .map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't check for drives. Try again.",
        )
    })?;
    // Idempotent reconciliation on every poll: gone -> missing, returned -> as_is,
    // ejected stays ejected while still plugged in. Remounted Ready drives re-arm
    // the photos watcher (eject->replug / kernel remount). The DB mutex only
    // covers row reads/writes — marker probes, mounts, and the dirty flush
    // run unlocked so a slow USB stick never stalls unrelated queries.
    let snapshot = crate::db::with_db(
        &state.db,
        || anyhow::anyhow!("db lock poisoned"),
        crate::db::list_drives,
    )
    .unwrap_or_default();
    // The scan mounts returning drives, and a dirty exFAT one is repaired
    // before it mounts: blocking work, kept off the async workers.
    let manager = state.drive_manager.clone();
    let scanned = drives.clone();
    let plan = tokio::task::spawn_blocking(move || manager.reconcile_scan(&snapshot, &scanned))
        .await
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't check for drives. Try again.",
            )
        })?;
    let (rows, remounted) = crate::db::with_db(
        &state.db,
        || anyhow::anyhow!("db lock poisoned"),
        |conn| {
            let remounted = state.drive_manager.reconcile_apply(conn, plan)?;
            let rows = crate::db::list_drives(conn)?;
            Ok((rows, remounted))
        },
    )
    .unwrap_or_default();
    // Only a drive that is really mounted hides the device it lives on, so a
    // disconnected remembered drive never hides the closed LUKS stick that
    // took its kernel name.
    let known_devices = known_devices(&rows, &state.drive_manager);
    // Drop photos watches for drives that are no longer Ready.
    for row in &rows {
        if row.state != "as_is" && row.state != "readonly" {
            // Best-effort flush if the mount path is still reachable (e.g.
            // ejected-but-plugged). Unplugged drives skip flush.
            if !row.mount_point.is_empty() {
                let mount = std::path::Path::new(&row.mount_point);
                if mount.is_dir() {
                    let _ = state.ram_cache.flush_drive_dirty(&row.id, mount);
                }
            }
            state.photos.unwatch_mount(&row.id);
            state.search_index.unwatch_mount(&row.id);
            state.ram_cache.drop_drive(&row.id);
        }
    }
    for (id, mount) in remounted {
        state.search_index.watch_mount(&id, mount.clone());
        state.photos.watch_mount(&id, mount);
    }
    let candidates: Vec<_> = drives
        .into_iter()
        .filter(|d| {
            d.is_storage_candidate()
                && (d.removable || d.usb || d.mount_point.is_some())
                && !known_devices.contains(&d.name)
        })
        .collect();
    // Probing each disk's filesystems runs blkid — off the async worker.
    let manager = state.drive_manager.clone();
    let described = tokio::task::spawn_blocking(move || {
        candidates
            .into_iter()
            .map(|d| {
                let (encrypted, locked) = encrypted_and_locked(manager.probe(), &d);
                (d, encrypted, locked)
            })
            .collect::<Vec<_>>()
    })
    .await
    .map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't check for drives. Try again.",
        )
    })?;
    Ok(Json(
        described
            .into_iter()
            .map(|(d, encrypted, locked)| {
                let run = state.format.running_on_device(&d.name);
                DetectedDriveJson {
                    formatting: run.is_some(),
                    format_id: run.map(|r| r.id),
                    name: d.name,
                    model: d.model,
                    size_bytes: d.size_bytes,
                    removable: d.removable,
                    usb: d.usb,
                    mount_point: d.mount_point,
                    fs_type: d.fs_type,
                    encrypted,
                    locked,
                    read_only: d.mount_readonly,
                }
            })
            .collect(),
    ))
}

/// Device names hidden from the detected list because a remembered drive is
/// mounted on them right now. A disconnected (`missing`) row hides nothing.
fn known_devices(
    rows: &[crate::db::DriveRow],
    manager: &crate::drives::DriveManager,
) -> std::collections::HashSet<String> {
    rows.iter()
        .filter(|d| {
            (d.state == "as_is" || d.state == "readonly") && manager.mount_is_live(&d.mount_point)
        })
        .map(|d| d.device.clone())
        .collect()
}

/// Whether a detected physical drive holds a LUKS container, and whether that
/// container is closed (locked) right now. A plain drive is neither.
fn encrypted_and_locked(
    probe: &dyn crate::drives::fsprobe::FsProbe,
    d: &crate::drives::detect::DetectedDrive,
) -> (bool, bool) {
    let is_luks = crate::drives::fsprobe::is_luks_type;
    let parts = probe.probe_disk(&d.name);
    let luks_part = parts.iter().find(|p| is_luks(&p.fs_type));
    let luks_name = luks_part.map(|p| p.name.clone()).or_else(|| {
        d.fs_type
            .as_deref()
            .filter(|fs| is_luks(fs))
            .map(|_| d.name.clone())
    });
    let encrypted = luks_name.is_some();
    let locked = encrypted
        && !crate::drives::crypt::vault::luks_partition_is_mapped(
            luks_name.as_deref().unwrap_or(&d.name),
        );
    (encrypted, locked)
}

/// A passive look inside a detected drive: nothing is written, and a mount
/// Luna makes for it is read-only and gone again before this returns.
async fn peek(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(name): Path<String>,
) -> Result<Json<PeekJson>, (StatusCode, Json<serde_json::Value>)> {
    require_admin(user)?;
    let _device_guard = lock_idle_device(&state, &name).await?;
    let device = find_device(&name).await.ok_or_else(|| {
        json_error(
            StatusCode::NOT_FOUND,
            "Luna can't see a drive with that name.",
        )
    })?;
    let manager = state.drive_manager.clone();
    let peek = tokio::task::spawn_blocking(move || {
        let _device_guard = _device_guard;
        manager.peek(&device)
    })
    .await
    .map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't look inside this drive. Try again.",
        )
    })?;
    let mut sample: Vec<InspectEntryJson> = peek
        .summary
        .entries
        .into_iter()
        .map(|e| InspectEntryJson {
            name: e.name,
            kind: e.kind,
        })
        .collect();
    sample.sort_by(|a, b| {
        (a.kind != "folder")
            .cmp(&(b.kind != "folder"))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    // Counts are of what a person would see: hidden names (and Luna's own
    // bookkeeping) are not "files on the drive" to them.
    let folders = sample.iter().filter(|e| e.kind == "folder").count() as u64;
    let files = sample.len() as u64 - folders;
    sample.truncate(5);
    Ok(Json(PeekJson {
        readable: peek.readable,
        encrypted: peek.encrypted,
        fs_type: peek.fs_type,
        has_marker: peek.has_marker,
        needs_setup: peek.needs_setup,
        folders,
        files,
        sample,
    }))
}

async fn inspect(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(name): Path<String>,
) -> Result<Json<InspectionJson>, (StatusCode, Json<serde_json::Value>)> {
    require_admin(user)?;
    let _device_guard = lock_idle_device(&state, &name).await?;
    let device = find_device(&name).await.ok_or_else(|| {
        json_error(
            StatusCode::NOT_FOUND,
            "Luna can't see a drive with that name.",
        )
    })?;
    // Inspect mounts and probes the drive — off the async worker.
    let manager = state.drive_manager.clone();
    let inspection = tokio::task::spawn_blocking(move || {
        let _device_guard = _device_guard;
        manager.inspect(&device)
    })
    .await
    .ok()
    .and_then(|r| r.ok())
    .ok_or_else(|| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't look at this drive safely. Make sure it's plugged in and try again.",
        )
    })?;
    let cant_protect_reason =
        crate::api::drive_crypt::protect_blocker(&state, &inspection.device).await;
    Ok(Json(InspectionJson {
        can_protect: cant_protect_reason.is_none(),
        cant_protect_reason,
        device: inspection.device,
        model: inspection.model,
        fs_type: inspection.fs_type,
        mount_point: inspection.mount_point.to_string_lossy().into_owned(),
        mounted_by_luna: inspection.mounted_by_luna,
        has_marker: inspection.has_marker,
        folders: inspection.summary.folders,
        files: inspection.summary.files,
        unreadable: inspection.summary.unreadable,
        entries: inspection
            .summary
            .entries
            .into_iter()
            .map(|e| InspectEntryJson {
                name: e.name,
                kind: e.kind,
            })
            .collect(),
        needs_setup: inspection.needs_setup,
        readable: inspection.readable,
        writable: inspection.writable,
        encrypted: inspection.encrypted,
    }))
}

async fn adopt(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(name): Path<String>,
    Json(body): Json<AdoptBody>,
) -> Result<Json<DriveJson>, (StatusCode, Json<serde_json::Value>)> {
    require_admin(user)?;
    let _device_guard = lock_idle_device(&state, &name).await?;
    let label = body.label.trim().to_string();
    if label.is_empty() || label.chars().count() > 80 {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Give this drive a name between 1 and 80 characters.",
        ));
    }
    let device = find_device(&name).await.ok_or_else(|| {
        json_error(
            StatusCode::NOT_FOUND,
            "Luna can't see a drive with that name.",
        )
    })?;
    // Adopt mounts and probes the drive while holding the DB lock — off the
    // async worker so a slow disk can't stall unrelated requests.
    let (manager, db) = (state.drive_manager.clone(), state.db.clone());
    let row = tokio::task::spawn_blocking(move || {
        let _device_guard = _device_guard;
        // A dirty exFAT drive is repaired here, before the DB lock: the
        // repair can take minutes and nothing else may wait on it.
        manager.check_before_adopt(&device);
        crate::db::with_db(
            &db,
            || anyhow::anyhow!("db lock poisoned"),
            |conn| manager.adopt(conn, &device, &label),
        )
    })
    .await
    .unwrap_or_else(|_| Err(anyhow::anyhow!("task failed")))
    .map_err(|e| {
        let plain = plain_adopt_error(&e);
        // The drive is added in that case, so "couldn't add" would be untrue;
        // for a LUKS container the answer is to enter its password instead.
        let message = if plain == ADDED_NOT_READ || plain == crate::drives::ENCRYPTED_MESSAGE {
            plain
        } else {
            format!("Luna couldn't add this drive. {plain}")
        };
        json_error(StatusCode::BAD_REQUEST, message)
    })?;
    if !row.mount_point.is_empty() {
        let mount = PathBuf::from(&row.mount_point);
        state.search_index.watch_mount(&row.id, mount.clone());
        state.photos.watch_mount(&row.id, mount);
    }
    Ok(Json(row.into()))
}

async fn release(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(name): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    require_admin(user)?;
    let _device_guard = lock_idle_device(&state, &name).await?;
    state.drive_manager.release_foreign(&name).map_err(|err| {
        tracing::warn!(error = %err, drive = %name, "could not release an inspected drive");
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't finish closing this drive. Unplug it, wait a few seconds, and plug it back in.",
        )
    })?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// Force a complete discovery pass on one ready, writable drive. This is the
/// explicit recovery escape hatch: normal changes and retries run on their
/// own through the shared drive catalog.
async fn rescan(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    require_admin(user)?;
    let drive = crate::db::with_db(
        &state.db,
        || anyhow::anyhow!("db lock poisoned"),
        |conn| crate::db::get_drive(conn, &id),
    )
    .map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't read this drive's details. Try again.",
        )
    })?
    .ok_or_else(|| json_error(StatusCode::NOT_FOUND, "Luna doesn't know this drive."))?;
    if drive.state != "as_is" || drive.mount_point.is_empty() {
        return Err(json_error(
            StatusCode::CONFLICT,
            "This drive isn't ready to scan. Connect it and try again.",
        ));
    }
    let mount = PathBuf::from(&drive.mount_point);
    if !state.drive_manager.mount_is_live(&drive.mount_point) {
        return Err(json_error(
            StatusCode::CONFLICT,
            "This drive isn't connected right now. Plug it in and try again.",
        ));
    }
    let check_id = id.clone();
    let check_mount = mount.clone();
    let valid = tokio::task::spawn_blocking(move || {
        crate::drives::drive_db::verify_id(&check_mount, &check_id).is_ok()
    })
    .await
    .unwrap_or(false);
    if !valid {
        return Err(json_error(
            StatusCode::CONFLICT,
            "Luna can't use this drive right now. Unplug it, wait a few seconds, and plug it in again.",
        ));
    }
    if state.search_index.watched_mount(&id).as_deref() != Some(mount.as_path()) {
        state.search_index.watch_mount(&id, mount);
    }
    if !state.search_index.force_rescan(&id) {
        return Err(json_error(
            StatusCode::CONFLICT,
            "Luna isn't watching this drive right now. Try again in a moment.",
        ));
    }
    Ok(Json(serde_json::json!({
        "ok": true,
        "queued": 1,
        "busy": true,
    })))
}

async fn eject(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    require_admin(user)?;
    let (st, drive) = (state.clone(), id.clone());
    closed_drive(&state, &id, EJECT_FAILED, move || {
        let eject_err =
            |e: anyhow::Error| json_error(StatusCode::BAD_REQUEST, plain_eject_error(&e));
        // Only the row reads and writes hold the DB lock; the unmount itself
        // can take seconds on a slow stick and must not stall other queries.
        let row = crate::db::with_db(
            &st.db,
            || anyhow::anyhow!("db lock poisoned"),
            |conn| crate::db::get_drive(conn, &drive),
        )
        .map_err(eject_err)?
        .ok_or_else(|| eject_err(anyhow::anyhow!("Luna doesn't know this drive.")))?;
        if row.state == "ejected" && !row.encrypted {
            return Ok(());
        }
        st.drive_manager.eject_unmount(&row).map_err(eject_err)?;
        let mark_ejected = || {
            crate::db::with_db(
                &st.db,
                || anyhow::anyhow!("db lock poisoned"),
                |conn| {
                    if row.encrypted {
                        // An encrypted drive has no "ejected" state: closing
                        // its container disconnects it like an unplugged drive.
                        crate::drives::crypt::vault::mark_disconnected(conn, &drive)?;
                    } else {
                        crate::db::set_drive_state(conn, &drive, "ejected")?;
                    }
                    Ok(())
                },
            )
        };
        mark_ejected()
            .or_else(|_| mark_ejected())
            .map_err(eject_err)
    })
    .await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn remove(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    require_admin(user)?;
    let (st, drive) = (state.clone(), id.clone());
    closed_drive(&state, &id, REMOVE_FAILED, move || {
        crate::db::with_db(
            &st.db,
            || anyhow::anyhow!("db lock poisoned"),
            |conn| st.drive_manager.remove(conn, &drive),
        )
        .map_err(|e| json_error(StatusCode::BAD_REQUEST, plain_remove_error(&e)))
    })
    .await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// Run `unmount` (eject or remove) with the drive closed to RAM-buffered
/// saves: no new ones are accepted, and every one already accepted — including
/// one a background task is writing right now — lands before the unmount.
/// Uploads that were answered "saving" can never be dropped by the unmount.
async fn closed_drive(
    state: &AppState,
    id: &str,
    // Said when the work stops for a reason inside Luna. Names the action, such as eject.
    failed: &'static str,
    unmount: impl Fn() -> Result<(), (StatusCode, Json<serde_json::Value>)> + Send + 'static,
) -> Result<(), (StatusCode, Json<serde_json::Value>)> {
    let original = crate::db::with_db(
        &state.db,
        || anyhow::anyhow!("db lock poisoned"),
        |conn| crate::db::get_drive(conn, id),
    )
    .map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't read this drive's settings.",
        )
    })?
    .ok_or_else(|| json_error(StatusCode::NOT_FOUND, "Luna doesn't know this drive."))?;
    let device_guard = lock_idle_device(state, &original.device).await?;
    let drive_guard = state.db.drive_lock(id).try_lock_owned().map_err(|_| {
        json_error(
            StatusCode::CONFLICT,
            "Luna is already working on this drive. Wait until it finishes.",
        )
    })?;
    state.ram_cache.begin_close(id);
    let cache_guard = CacheCloseGuard {
        cache: state.ram_cache.clone(),
        id: id.to_string(),
    };
    let (st, drive) = (state.clone(), id.to_string());
    tokio::task::spawn_blocking(move || {
        // The blocking operation owns these even if its HTTP request closes.
        let _device_guard = device_guard;
        let _drive_guard = drive_guard;
        let _cache_guard = cache_guard;
        // Background scans leave this drive alone until we're done with it.
        let _closing = st.drive_manager.begin_closing(&drive);
        flush_dirty_before_unmount(&st, &drive)?;
        // Luna's own photo and search scans keep folders of the drive open while
        // they run, which makes the unmount fail as "busy" — and the message then
        // blames the person. Tell them to stop first.
        let mount = crate::db::with_db(
            &st.db,
            || anyhow::anyhow!("db lock poisoned"),
            |conn| {
                Ok(crate::db::get_drive(conn, &drive)?
                    .filter(|d| !d.mount_point.is_empty())
                    .map(|d| PathBuf::from(d.mount_point)))
            },
        )
        .ok()
        .flatten();
        st.photos.unwatch_mount(&drive);
        st.search_index.unwatch_mount(&drive);
        let busy = |r: &Result<(), (StatusCode, Json<serde_json::Value>)>| {
            matches!(r, Err((_, body))
                if body.0["error"].as_str().is_some_and(|e| e.contains("still using")))
        };
        let mut out = unmount();
        // A scan in the middle of a folder lets go within a moment.
        for _ in 0..30 {
            if !busy(&out) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(500));
            out = unmount();
        }
        if out.is_err()
            && let Some(mount) = mount
        {
            // Still mounted: keep the drive's photos and search up to date.
            st.search_index.watch_mount(&drive, mount.clone());
            st.photos.watch_mount(&drive, mount);
        }
        out?;
        st.ram_cache.drop_drive(&drive);
        Ok(())
    })
    .await
    .unwrap_or_else(|_| Err(json_error(StatusCode::INTERNAL_SERVER_ERROR, failed)))
}

/// HTTP cancellation must not strand the RAM cache in its closing state.
struct CacheCloseGuard {
    cache: crate::drives::ram_cache::RamCache,
    id: String,
}

impl Drop for CacheCloseGuard {
    fn drop(&mut self) {
        self.cache.end_close(&self.id);
    }
}

/// Persist any dirty RAM writes for this drive before eject/remove.
fn flush_dirty_before_unmount(
    state: &AppState,
    id: &str,
) -> Result<(), (StatusCode, Json<serde_json::Value>)> {
    if state.ram_cache.dirty_rels_for_drive(id).is_empty() {
        return Ok(());
    }
    let mount = crate::db::with_db(
        &state.db,
        || anyhow::anyhow!("db lock poisoned"),
        |conn| {
            crate::db::get_drive(conn, id)?
                .filter(|d| !d.mount_point.is_empty())
                .map(|d| PathBuf::from(d.mount_point))
                .ok_or_else(|| anyhow::anyhow!("drive is not mounted"))
        },
    )
    .ok();
    let Some(mount) = mount else {
        return Err(json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna still needs to finish saving files on this drive, but the drive is not ready. Plug it back in and try again.",
        ));
    };
    state.ram_cache.flush_drive_dirty(id, &mount).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't finish saving files on this drive. Wait a moment and try again.",
        )
    })
}

async fn drive_health(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
) -> Result<Json<crate::drives::smart::DriveHealth>, (StatusCode, Json<serde_json::Value>)> {
    require_admin(user)?;
    let device = {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't reach your drives right now. Try again.",
            )
        })?;
        let drive = crate::db::get_drive(&conn, &id)
            .map_err(|_| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Luna couldn't read this drive's details. Try again.",
                )
            })?
            .ok_or_else(|| json_error(StatusCode::NOT_FOUND, "Luna doesn't know this drive."))?;
        drive.device
    };
    let health = tokio::task::spawn_blocking(move || crate::drives::smart::read(&device))
        .await
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't check this drive's health. Try again.",
            )
        })?;
    Ok(Json(health))
}

async fn drive_summary(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
) -> Result<Json<DriveSummaryJson>, (StatusCode, Json<serde_json::Value>)> {
    let (mount_point, disconnected, can_list_root, grant_shortcuts, can_see_space) = {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't reach your drives right now. Try again.",
            )
        })?;
        let drive = crate::db::get_drive(&conn, &id)
            .map_err(|_| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Luna couldn't read this drive's details. Try again.",
                )
            })?
            .ok_or_else(|| json_error(StatusCode::NOT_FOUND, "Luna doesn't know this drive."))?;
        if !crate::auth::has_drive_access(&user, &conn, &id) {
            return Err(json_error(
                StatusCode::FORBIDDEN,
                "You don't have permission to view this drive.",
            ));
        }
        // A disconnected drive (unplugged, or an encrypted drive whose
        // container is closed) has no mount point and nothing to read.
        let disconnected =
            drive.state == "missing" || drive.state == "ejected" || drive.mount_point.is_empty();
        let rows = crate::db::list_access_members_for_user(&conn, &user.id).unwrap_or_default();
        let (can_list_root, grant_shortcuts, can_see_space) =
            summary_access_for_drive(&user, &conn, &rows, &id);
        (
            drive.mount_point,
            disconnected,
            can_list_root,
            grant_shortcuts,
            can_see_space,
        )
    };

    if disconnected || !state.drive_manager.mount_is_live(&mount_point) {
        return Ok(Json(DriveSummaryJson {
            id,
            mounted: false,
            total_bytes: None,
            free_bytes: None,
            used_bytes: None,
            folders: None,
            files: None,
            shortcuts: grant_shortcuts,
        }));
    }

    let root = std::path::PathBuf::from(mount_point);
    let space = if can_see_space {
        let probe = root.clone();
        tokio::task::spawn_blocking(move || crate::drives::summary::disk_space(&probe))
            .await
            .unwrap_or(None)
    } else {
        None
    };
    let (folders, files, shortcuts) = if can_list_root {
        let (st, uid, did) = (state.clone(), user.clone(), id.clone());
        let (folders, files, shortcuts) =
            tokio::task::spawn_blocking(move || crate::api::files::root_summary(&st, &uid, &did))
                .await
                .map_err(|_| {
                    json_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "Luna couldn't read this drive. Try again.",
                    )
                })??;
        (Some(folders), Some(files), shortcuts)
    } else {
        (None, None, grant_shortcuts)
    };

    Ok(Json(DriveSummaryJson {
        id,
        mounted: true,
        total_bytes: space.as_ref().map(|s| s.total_bytes),
        free_bytes: space.as_ref().map(|s| s.free_bytes),
        used_bytes: space.as_ref().map(|s| s.used_bytes),
        folders,
        files,
        shortcuts,
    }))
}

/// The sysfs scan reads /proc + the mock-drive dir — run off the async worker.
pub(crate) async fn find_device(name: &str) -> Option<crate::drives::detect::DetectedDrive> {
    // No /proc/mounts off Linux (e.g. macOS dev hosts) — mock drives still scan.
    let name = name.to_string();
    tokio::task::spawn_blocking(move || {
        let mounts = std::fs::read_to_string("/proc/mounts").unwrap_or_default();
        crate::drives::detect::scan_with_dev_mocks(std::path::Path::new("/sys/block"), &mounts)
            .into_iter()
            .find(|d| d.name == name && d.is_storage_candidate())
    })
    .await
    .ok()
    .flatten()
}

/// Temporary mounts and adoption share one lock per physical device.
pub(crate) async fn lock_idle_device(
    state: &AppState,
    name: &str,
) -> Result<tokio::sync::OwnedMutexGuard<()>, (StatusCode, Json<serde_json::Value>)> {
    let guard = state
        .db
        .drive_lock(&format!("device:{name}"))
        .try_lock_owned()
        .map_err(|_| {
            json_error_code(
                StatusCode::CONFLICT,
                "drive_busy",
                "Luna is already working on this drive. Wait until it finishes.",
            )
        })?;
    Ok(guard)
}

pub(crate) fn require_admin(
    user: crate::auth::CurrentUser,
) -> Result<(), (StatusCode, Json<serde_json::Value>)> {
    if user.role != "admin" {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Only an Admin can manage drives.",
        ));
    }
    Ok(())
}

/// The drive's row was written, but reading it back failed.
const ADDED_NOT_READ: &str =
    "Luna added this drive but couldn't read it back right away. Refresh the page to see it.";

fn plain_adopt_error(err: &anyhow::Error) -> String {
    let text = err.to_string();
    let lower = text.to_ascii_lowercase();
    if text == crate::drives::NEEDS_SETUP_MESSAGE {
        crate::drives::NEEDS_SETUP_MESSAGE.into()
    } else if text == crate::drives::ENCRYPTED_MESSAGE {
        crate::drives::ENCRYPTED_MESSAGE.into()
    } else if lower.contains("no space")
        || lower.contains("disk full")
        || lower.contains("file too large")
        || lower.contains("os error 28")
    {
        "It is full, so free some space and try again.".into()
    } else if lower.contains("will not accept new files")
        || lower.contains("lock switch")
        || lower.contains("read-only")
        || lower.contains("os error 30")
    {
        crate::drives::WRITE_REJECTED_MESSAGE.into()
    } else if lower.contains("could not mark") {
        "Unplug it, plug it back in, and try again.".into()
    } else if lower.contains("system disk") {
        "That's the drive Luna runs from, so Luna won't use it for your files.".into()
    } else if lower.contains("give the drive a name") {
        "Give the drive a name first.".into()
    } else if lower.contains("added but could not be read back") {
        ADDED_NOT_READ.into()
    } else if lower.contains("mount") {
        "Make sure the drive is plugged in, then try again.".into()
    } else {
        "Try again.".into()
    }
}

/// User-facing eject errors — never dump raw mount paths or UUIDs.
fn plain_eject_error(err: &anyhow::Error) -> String {
    let text = err.to_string();
    let lower = text.to_ascii_lowercase();
    if lower.contains("doesn't know") {
        "Luna doesn't know this drive.".into()
    } else if lower.contains("close any files")
        || lower.contains("target is busy")
        || lower.contains("device is busy")
        || lower.contains("busy")
    {
        "Something is still using this drive, like a copy or a file that's open. Wait for it to finish, then try again."
            .into()
    } else if lower.contains("finish writing") {
        "Luna couldn't finish writing to this drive, so it isn't safe to unplug yet. Try again."
            .into()
    } else {
        EJECT_FAILED.into()
    }
}

const EJECT_FAILED: &str =
    "Luna couldn't eject this drive safely, so don't unplug it yet. Try again in a moment.";

/// User-facing remove errors — DriveManager already returns plain copy for
/// real failures; strip raw OS paths if anything else leaks through.
fn plain_remove_error(err: &anyhow::Error) -> String {
    let text = err.to_string();
    let lower = text.to_ascii_lowercase();
    if lower.contains("doesn't know") {
        "Luna doesn't know this drive.".into()
    } else if lower.contains("plug the drive") {
        "Plug the drive back in so Luna can remove its hidden Luna file, then try again.".into()
    } else if lower.contains("hidden luna file") {
        "Luna couldn't remove its hidden Luna file from this drive. Try again.".into()
    } else {
        REMOVE_FAILED.into()
    }
}

const REMOVE_FAILED: &str = "Luna couldn't remove this drive. Try again.";

impl From<crate::db::DriveRow> for DriveJson {
    fn from(d: crate::db::DriveRow) -> Self {
        Self {
            id: d.id,
            label: d.label,
            state: d.state,
            fs_type: d.fs_type,
            device: d.device,
            mount_point: d.mount_point,
            mounted: false,
            writable: false,
            caps: String::new(),
            encrypted: d.encrypted,
            formatting: false,
            format_id: None,
            summary: None,
            health: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::db;

    /// A state whose drive manager uses `mock`, with one drive `d1` at
    /// `mount_point` and an Admin to ask as.
    fn app_with_mount(
        mock: &std::sync::Arc<crate::drives::mount::MockMounter>,
        dir: &std::path::Path,
        mount_point: &str,
    ) -> (crate::AppState, String) {
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let drive_manager =
            std::sync::Arc::new(crate::drives::DriveManager::new(mock.clone(), dir));
        let state = crate::AppState::new(conn, drive_manager, dir);
        {
            let conn = state.db.lock().unwrap();
            db::upsert_drive(&conn, "d1", "Photos", "as_is", "ext4", "sdz", mount_point).unwrap();
        }
        let admin = state
            .auth
            .register("Max", "Max", "hunter22hunter1", "admin")
            .unwrap();
        let token = state.auth.issue_device_token(&admin).unwrap();
        (state, token)
    }

    async fn get_json(state: &crate::AppState, token: &str, uri: &str) -> serde_json::Value {
        let router = axum::Router::new()
            .merge(super::router())
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::guard,
            ))
            .with_state(state.clone());
        let response = tower::ServiceExt::oneshot(
            router,
            axum::http::Request::builder()
                .uri(uri)
                .header("Authorization", format!("Bearer {token}"))
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn call_json(
        state: &crate::AppState,
        token: &str,
        method: axum::http::Method,
        uri: &str,
    ) -> (axum::http::StatusCode, serde_json::Value) {
        let router = axum::Router::new()
            .merge(super::router())
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::guard,
            ))
            .with_state(state.clone());
        let response = tower::ServiceExt::oneshot(
            router,
            axum::http::Request::builder()
                .method(method)
                .uri(uri)
                .header("Authorization", format!("Bearer {token}"))
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or_default())
    }

    #[tokio::test]
    async fn a_disconnected_encrypted_drive_reports_encrypted_unmounted_and_no_locked_field() {
        use crate::drives::mount::Mounter;
        let dir = tempfile::tempdir().unwrap();
        let mock = crate::drives::mount::shared_mock();
        let mount = dir.path().join("mounts/drives/d1");
        let mount_str = mount.to_str().unwrap().to_string();
        let (state, token) = app_with_mount(&mock, dir.path(), &mount_str);
        // A stale live mount left behind by a crash must not make a
        // disconnected encrypted drive look open.
        mock.mount("/dev/mapper/luna-vault-d1", &mount, false)
            .unwrap();
        {
            let conn = state.db.lock().unwrap();
            db::set_drive_encrypted(&conn, "d1", true).unwrap();
            crate::drives::crypt::vault::mark_disconnected(&conn, "d1").unwrap();
        }
        let list = get_json(&state, &token, "/api/v1/drives").await;
        assert_eq!(list[0]["encrypted"], true);
        assert_eq!(list[0]["mounted"], false);
        assert!(list[0].get("locked").is_none(), "a row has no locked state");

        // A disconnected drive is simply not ready: summary says unmounted,
        // rescan is a plain conflict (not a removed 423 gate).
        let summary = get_json(&state, &token, "/api/v1/drives/d1/summary").await;
        assert_eq!(summary["mounted"], false);
        let (status, body) = call_json(
            &state,
            &token,
            axum::http::Method::POST,
            "/api/v1/drives/d1/rescan",
        )
        .await;
        assert_eq!(status, axum::http::StatusCode::CONFLICT, "{body}");
    }

    #[tokio::test]
    async fn list_reports_a_live_mount_of_an_encrypted_drive_as_mounted() {
        use crate::drives::mount::Mounter;
        let dir = tempfile::tempdir().unwrap();
        let mock = crate::drives::mount::shared_mock();
        let mount = dir.path().join("mounts/drives/d1");
        let mount_str = mount.to_str().unwrap().to_string();
        let (state, token) = app_with_mount(&mock, dir.path(), &mount_str);
        mock.mount("/dev/mapper/luna-vault-d1", &mount, false)
            .unwrap();
        {
            let conn = state.db.lock().unwrap();
            db::set_drive_encrypted(&conn, "d1", true).unwrap();
        }
        let list = get_json(&state, &token, "/api/v1/drives").await;
        assert_eq!(list[0]["encrypted"], true);
        assert_eq!(list[0]["mounted"], true);
    }

    #[test]
    fn known_devices_only_hides_devices_with_a_live_mount() {
        use crate::drives::mount::Mounter;
        let dir = tempfile::tempdir().unwrap();
        let mock = crate::drives::mount::shared_mock();
        let mgr = crate::drives::DriveManager::new(mock.clone(), dir.path());
        let mount = mgr.adopted_mount_point("d1");
        mock.mount("m", &mount, false).unwrap();
        let live = db::DriveRow {
            id: "d1".into(),
            label: "Photos".into(),
            state: "as_is".into(),
            fs_type: "ext4".into(),
            device: "sdb".into(),
            mount_point: mount.to_string_lossy().into_owned(),
            encrypted: true,
        };
        let disconnected = db::DriveRow {
            id: "d2".into(),
            label: "Other".into(),
            state: "missing".into(),
            fs_type: "ext4".into(),
            device: "sdc".into(),
            mount_point: String::new(),
            encrypted: true,
        };
        let rows = [live, disconnected];
        let known = super::known_devices(&rows, &mgr);
        assert!(known.contains("sdb"));
        assert!(
            !known.contains("sdc"),
            "a disconnected encrypted row must not hide the closed LUKS stick at sdc"
        );
    }

    #[test]
    fn a_detected_luks_drive_is_encrypted_and_locked_until_its_container_is_open() {
        use crate::drives::fsprobe::{FsInfo, MockFsProbe};
        let probe = MockFsProbe::default();
        probe.disks.lock().unwrap().insert(
            "sdb".into(),
            vec![FsInfo {
                name: "sdb1".into(),
                fs_type: "crypto_LUKS".into(),
                label: String::new(),
                size_bytes: 1 << 30,
            }],
        );
        let det = crate::drives::detect::DetectedDrive {
            name: "sdb".into(),
            model: "Stick".into(),
            size_bytes: 1 << 30,
            removable: true,
            usb: true,
            mount_point: None,
            fs_type: None,
            mount_readonly: false,
            diskseq: None,
        };
        let (encrypted, locked) = super::encrypted_and_locked(&probe, &det);
        assert!(encrypted, "a closed LUKS partition is recognised");
        assert!(locked, "and it is locked while no dm mapper holds it");
        let probe = MockFsProbe::default();
        probe.disks.lock().unwrap().insert(
            "sdb".into(),
            vec![FsInfo {
                name: "sdb1".into(),
                fs_type: "exfat".into(),
                label: String::new(),
                size_bytes: 1 << 30,
            }],
        );
        let (encrypted, locked) = super::encrypted_and_locked(&probe, &det);
        assert!(!encrypted && !locked);
    }

    #[tokio::test]
    async fn list_reports_dead_luna_mount_as_unmounted() {
        use crate::drives::mount::Mounter;
        let dir = tempfile::tempdir().unwrap();
        let mock = crate::drives::mount::shared_mock();
        let mount = dir.path().join("mounts/drives/d1");
        let mount_str = mount.to_str().unwrap().to_string();
        let (state, token) = app_with_mount(&mock, dir.path(), &mount_str);
        let before = get_json(&state, &token, "/api/v1/drives").await;
        assert_eq!(before[0]["mounted"], false);
        mock.mount("/dev/sdz", &mount, false).unwrap();
        let after = get_json(&state, &token, "/api/v1/drives").await;
        assert_eq!(after[0]["mounted"], true);
    }

    #[tokio::test]
    async fn summary_dead_mount_has_no_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let mock = crate::drives::mount::shared_mock();
        let mount = dir.path().join("mounts/drives/d1");
        // An empty folder left behind, on the system disk: not a live mount.
        std::fs::create_dir_all(&mount).unwrap();
        let (state, token) = app_with_mount(&mock, dir.path(), mount.to_str().unwrap());
        let summary = get_json(&state, &token, "/api/v1/drives/d1/summary").await;
        assert_eq!(summary["mounted"], false);
        assert!(summary["total_bytes"].is_null());
        assert!(summary["free_bytes"].is_null());
        assert!(summary["used_bytes"].is_null());
    }

    #[tokio::test]
    async fn fixture_paths_outside_luna_mounts_stay_mounted() {
        let dir = tempfile::tempdir().unwrap();
        let mock = crate::drives::mount::shared_mock();
        let (state, token) = app_with_mount(&mock, dir.path(), "/mnt/d1");
        let list = get_json(&state, &token, "/api/v1/drives").await;
        assert_eq!(list[0]["mounted"], true);
    }

    /// Build a state + router pair with one adopted drive and a member who
    /// can see it (a grant), so the drives list reaches the per-user fields.
    fn app_with_drive_and_member() -> (tempfile::TempDir, crate::AppState, String, String, String) {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        // A real adopted drive root: a Luna marker beside the data. Caps are
        // derived from the drive's private registry, so a made-up path with
        // no marker reads as "drive away" and reports no access.
        let mount = dir.path().join("mounts/d1");
        std::fs::create_dir_all(&mount).unwrap();
        let prefix = luna_core::marker::pick_prefix(&mount).unwrap();
        crate::drives::drive_db::create(
            &mount,
            &luna_core::marker::Marker::new("d1", "Photos"),
            &prefix,
        )
        .unwrap();
        let drive_manager = std::sync::Arc::new(crate::drives::DriveManager::new(
            crate::drives::mount::shared_mock(),
            dir.path(),
        ));
        let state = crate::AppState::new(conn, drive_manager, dir.path());
        {
            let conn = state.db.lock().unwrap();
            db::upsert_drive(
                &conn,
                "d1",
                "Photos",
                "as_is",
                "ext4",
                "sdz",
                mount.to_str().unwrap(),
            )
            .unwrap();
        }
        let admin = state
            .auth
            .register("Max", "Max", "hunter22hunter1", "admin")
            .unwrap();
        let member = state
            .auth
            .register("Jamie", "Jamie", "hunter22hunter1", "user")
            .unwrap();
        {
            let conn = state.db.lock().unwrap();
            db::insert_access_member(
                &conn,
                &db::AccessMemberRow {
                    id: "m1".into(),
                    subject_kind: crate::access::KIND_PATH.into(),
                    drive_id: "d1".into(),
                    path: String::new(),
                    album_id: String::new(),
                    user_id: member.id.clone(),
                    caps: crate::access::CAP_VIEW,
                    created_by: admin.id.clone(),
                },
            )
            .unwrap();
        }
        let admin_token = state.auth.issue_device_token(&admin).unwrap();
        let member_token = state.auth.issue_device_token(&member).unwrap();
        (dir, state, admin_token, member_token, member.id)
    }

    async fn get_drives(state: &crate::AppState, token: &str) -> Vec<serde_json::Value> {
        let router = axum::Router::new()
            .merge(super::router())
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::guard,
            ))
            .with_state(state.clone());
        let response = tower::ServiceExt::oneshot(
            router,
            axum::http::Request::builder()
                .uri("/api/v1/drives")
                .header("Authorization", format!("Bearer {token}"))
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn members_see_their_access_but_not_server_paths() {
        let (_dir, state, admin_token, member_token, _member_id) = app_with_drive_and_member();
        let admin_view = get_drives(&state, &admin_token).await;
        let member_view = get_drives(&state, &member_token).await;
        assert!(
            !admin_view[0]["mount_point"]
                .as_str()
                .unwrap_or("")
                .is_empty(),
            "the Admin sees the OS mount path"
        );
        assert_eq!(admin_view[0]["caps"], "full+share");
        // The member sees the drive (their grant) with only their own
        // access — the OS mount path and device node stay server plumbing.
        assert_eq!(member_view[0]["mount_point"], "");
        assert_eq!(member_view[0]["device"], "");
        assert_eq!(member_view[0]["writable"], false);
        assert!(member_view[0].get("summary").is_none());
        assert!(member_view[0].get("health").is_none());
    }

    #[tokio::test]
    async fn list_include_summary_and_health_respects_role_and_mount_state() {
        let (_dir, state, admin_token, member_token, _member_id) = app_with_drive_and_member();
        // Plain request omits inline fields completely.
        let plain = get_json(&state, &admin_token, "/api/v1/drives").await;
        assert!(plain[0].get("summary").is_none());
        assert!(plain[0].get("health").is_none());

        // Admin with include=summary,health gets both on a ready mounted drive.
        let admin_inc = get_json(
            &state,
            &admin_token,
            "/api/v1/drives?include=summary,health",
        )
        .await;
        assert_eq!(admin_inc[0]["summary"]["id"], "d1");
        assert_eq!(admin_inc[0]["summary"]["mounted"], true);
        assert_eq!(admin_inc[0]["health"]["available"], false);
        assert_eq!(admin_inc[0]["health"]["reason"], "not_a_hard_drive");

        // Member with include=summary,health gets summary but never health.
        let member_inc = get_json(
            &state,
            &member_token,
            "/api/v1/drives?include=summary,health",
        )
        .await;
        assert_eq!(member_inc[0]["summary"]["id"], "d1");
        assert_eq!(member_inc[0]["summary"]["mounted"], true);
        assert!(member_inc[0].get("health").is_none());

        // Disconnected drive omits inline summary and health.
        {
            let conn = state.db.lock().unwrap();
            db::set_drive_state(&conn, "d1", "missing").unwrap();
        }
        let missing = get_json(
            &state,
            &admin_token,
            "/api/v1/drives?include=summary,health",
        )
        .await;
        assert!(missing[0].get("summary").is_none());
        assert!(missing[0].get("health").is_none());
    }

    #[test]
    fn empty_database_lists_empty() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        assert!(db::list_drives(&conn).unwrap().is_empty());
    }

    #[test]
    fn needs_setup_error_is_plain_language() {
        let err = anyhow::anyhow!("{}", crate::drives::NEEDS_SETUP_MESSAGE);
        let needs_setup = super::plain_adopt_error(&err);
        assert_eq!(needs_setup, crate::drives::NEEDS_SETUP_MESSAGE);
        assert!(!needs_setup.to_ascii_lowercase().contains("installer"));

        let raw = anyhow::anyhow!(
            "Luna could not mark this drive as its own. could not write the marker: Read-only file system (os error 30)"
        );
        let plain = super::plain_adopt_error(&raw);
        assert_eq!(plain, crate::drives::WRITE_REJECTED_MESSAGE);
        assert!(!plain.contains("os error"));
    }

    #[test]
    fn marker_full_and_generic_are_not_needs_setup() {
        let full = anyhow::anyhow!(
            "Luna could not mark this drive as its own. could not write the marker: No space left on device (os error 28)"
        );
        let full_plain = super::plain_adopt_error(&full);
        assert!(full_plain.contains("full"));
        assert!(!full_plain.to_ascii_lowercase().contains("installer"));

        let other = anyhow::anyhow!(
            "Luna could not mark this drive as its own. could not write the marker: Permission denied (os error 13)"
        );
        let unnamed = anyhow::anyhow!("Give the drive a name first.");
        assert_eq!(
            super::plain_adopt_error(&unnamed),
            "Give the drive a name first."
        );
        let other_plain = super::plain_adopt_error(&other);
        assert!(other_plain.contains("Unplug"));
        assert!(!other_plain.to_ascii_lowercase().contains("installer"));
        assert!(!other_plain.contains("os error"));
    }

    #[test]
    fn eject_errors_never_leak_paths_or_uuids() {
        let busy = anyhow::anyhow!("Close any files open from this drive, then try again.");
        let plain = super::plain_eject_error(&busy);
        assert!(plain.starts_with("Something is still using this drive"));
        assert!(!plain.contains("/var/lib"));

        let raw = anyhow::anyhow!(
            "unmount /var/lib/luna/mounts/drives/4b8d8abb-c7da-4d24-960a-7670030b96e5 failed: umount: no mount point specified."
        );
        let plain_raw = super::plain_eject_error(&raw);
        assert!(plain_raw.starts_with("Luna couldn't eject"));
        assert!(!plain_raw.contains("4b8d8abb"));
        assert!(!plain_raw.contains("/var/lib"));
        assert!(!plain_raw.contains("umount"));
    }

    #[test]
    fn remove_errors_stay_plain_language() {
        let unknown = anyhow::anyhow!("Luna doesn't know this drive.");
        assert_eq!(
            super::plain_remove_error(&unknown),
            "Luna doesn't know this drive."
        );

        let sticker = anyhow::anyhow!(
            "Luna couldn't remove its hidden Luna file from this drive. Try again."
        );
        let plain = super::plain_remove_error(&sticker);
        assert!(plain.contains("hidden Luna file"));
        assert!(!plain.contains("os error"));

        let raw = anyhow::anyhow!(
            "remove_file /var/lib/luna/mounts/drives/aabbccdd/.luna-3f6a8c1e-9b2d-4a7c-8e5f-1a2b3c4d5e6f.sqlite3: Permission denied (os error 13)"
        );
        let plain_raw = super::plain_remove_error(&raw);
        assert_eq!(plain_raw, "Luna couldn't remove this drive. Try again.");
        assert!(!plain_raw.contains("/var/lib"));
        assert!(!plain_raw.contains("os error"));
    }

    // ---- eject / remove / release over HTTP -----------------------------

    use axum::http::{Method, Request, StatusCode};

    struct DriveApp {
        _dir: tempfile::TempDir,
        state: crate::AppState,
        router: axum::Router,
        mounter: std::sync::Arc<crate::drives::mount::MockMounter>,
        admin: String,
        member: String,
        drive_id: String,
    }

    /// A drive Luna adopted on a mock mount, plus an Admin and a member.
    fn drive_app() -> DriveApp {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        let mounter = crate::drives::mount::shared_mock();
        let drive_manager = std::sync::Arc::new(crate::drives::DriveManager::new(
            mounter.clone(),
            dir.path(),
        ));
        let device = crate::drives::detect::DetectedDrive {
            name: "sdz".into(),
            model: "Test Drive".into(),
            size_bytes: 1000,
            removable: true,
            usb: true,
            mount_point: None,
            fs_type: Some("ext4".into()),
            mount_readonly: false,
            diskseq: None,
        };
        let row = drive_manager.adopt(&conn, &device, "Photos").unwrap();
        let state = crate::AppState::new(conn, drive_manager, dir.path());
        let admin = state
            .auth
            .register("Max", "Max", "hunter22hunter1", "admin")
            .unwrap();
        let member = state
            .auth
            .register("Jamie", "Jamie", "hunter22hunter1", "user")
            .unwrap();
        let (admin, member) = (
            state.auth.issue_device_token(&admin).unwrap(),
            state.auth.issue_device_token(&member).unwrap(),
        );
        let router = axum::Router::new()
            .merge(super::router())
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::guard,
            ))
            .with_state(state.clone());
        DriveApp {
            _dir: dir,
            state,
            router,
            mounter,
            admin,
            member,
            drive_id: row.id,
        }
    }

    async fn post(app: &DriveApp, uri: &str, token: &str) -> (StatusCode, serde_json::Value) {
        let res = tower::ServiceExt::oneshot(
            app.router.clone(),
            Request::builder()
                .method(Method::POST)
                .uri(uri)
                .header("Authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(axum::body::Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
        let status = res.status();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null),
        )
    }

    fn drive_state(app: &DriveApp) -> Option<String> {
        let conn = app.state.db.lock().unwrap();
        db::get_drive(&conn, &app.drive_id)
            .unwrap()
            .map(|d| d.state)
    }

    #[tokio::test]
    async fn eject_unmounts_and_marks_the_drive_ejected() {
        let app = drive_app();
        assert_eq!(drive_state(&app).as_deref(), Some("as_is"));
        let (status, body) = post(
            &app,
            &format!("/api/v1/drives/{}/eject", app.drive_id),
            &app.admin,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["ok"], true);
        assert_eq!(drive_state(&app).as_deref(), Some("ejected"));
        assert_eq!(app.mounter.unmounts.lock().unwrap().len(), 1);
        // Pressing eject again is fine and unmounts nothing more.
        let (status, _) = post(
            &app,
            &format!("/api/v1/drives/{}/eject", app.drive_id),
            &app.admin,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(app.mounter.unmounts.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn eject_waits_out_a_brief_busy_moment() {
        let app = drive_app();
        *app.mounter.busy_unmounts.lock().unwrap() = 1;
        let (status, body) = post(
            &app,
            &format!("/api/v1/drives/{}/eject", app.drive_id),
            &app.admin,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(drive_state(&app).as_deref(), Some("ejected"));
    }

    #[tokio::test]
    async fn a_failed_eject_fails_fast_unless_the_drive_is_busy_and_keeps_it_ready() {
        let app = drive_app();
        *app.mounter.fail_unmount.lock().unwrap() = true;
        let started = std::time::Instant::now();
        let (status, body) = post(
            &app,
            &format!("/api/v1/drives/{}/eject", app.drive_id),
            &app.admin,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "a non-busy failure must not wait out the busy retries"
        );
        let message = body["error"].as_str().unwrap();
        assert!(message.starts_with("Luna couldn't eject"), "{message}");
        assert_eq!(drive_state(&app).as_deref(), Some("as_is"));
    }

    #[tokio::test]
    async fn remove_forgets_the_drive_and_clears_its_marker() {
        let app = drive_app();
        let mount = {
            let conn = app.state.db.lock().unwrap();
            std::path::PathBuf::from(
                db::get_drive(&conn, &app.drive_id)
                    .unwrap()
                    .unwrap()
                    .mount_point,
            )
        };
        assert!(luna_core::marker::read_marker(&mount).unwrap().is_some());
        let (status, body) = post(
            &app,
            &format!("/api/v1/drives/{}/remove", app.drive_id),
            &app.admin,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(drive_state(&app), None);
    }

    #[tokio::test]
    async fn drive_rescan_is_admin_only_and_checks_ready_state() {
        let app = drive_app();
        let uri = format!("/api/v1/drives/{}/rescan", app.drive_id);
        let (status, body) = post(&app, &uri, &app.member).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        let (status, body) = post(&app, &uri, &app.admin).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["ok"], true);
        assert_eq!(body["queued"], 1);
        assert!(
            app.state
                .search_index
                .watched_mount(&app.drive_id)
                .is_some()
        );

        {
            let conn = app.state.db.lock().unwrap();
            db::set_drive_state(&conn, &app.drive_id, "readonly").unwrap();
        }
        let (status, body) = post(&app, &uri, &app.admin).await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");

        let (status, body) = post(&app, "/api/v1/drives/not-a-drive/rescan", &app.admin).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    }

    #[tokio::test]
    async fn only_an_admin_can_eject_remove_or_release() {
        let app = drive_app();
        for uri in [
            format!("/api/v1/drives/{}/eject", app.drive_id),
            format!("/api/v1/drives/{}/remove", app.drive_id),
            "/api/v1/drives/sdz/release".to_string(),
            "/api/v1/drives/sdz/inspect".to_string(),
        ] {
            let (status, body) = post(&app, &uri, &app.member).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{uri}");
            assert_eq!(body["error"], "Only an Admin can manage drives.");
        }
        assert_eq!(
            drive_state(&app).as_deref(),
            Some("as_is"),
            "nothing changed"
        );
        assert!(app.mounter.unmounts.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn ejecting_or_removing_an_unknown_drive_says_so_plainly() {
        let app = drive_app();
        for uri in [
            "/api/v1/drives/not-a-drive/eject",
            "/api/v1/drives/not-a-drive/remove",
        ] {
            let (status, body) = post(&app, uri, &app.admin).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{uri}");
            let message = body["error"].as_str().unwrap();
            assert!(
                !message.contains('/') && !message.contains("sdz"),
                "{uri}: {message}"
            );
        }
    }

    #[tokio::test]
    async fn release_lets_go_of_an_inspected_drive_and_is_harmless_otherwise() {
        let app = drive_app();
        // Nothing was opened for inspection: still a success, never an error.
        let (status, body) = post(&app, "/api/v1/drives/sdy/release", &app.admin).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], true);
        assert!(app.mounter.unmounts.lock().unwrap().is_empty());
        // Inspecting a drive Luna can't see is a plain 404 (no hardware in tests).
        let (status, _) = post(&app, "/api/v1/drives/no-such-device/inspect", &app.admin).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _) = post(&app, "/api/v1/drives/no-such-device/adopt", &app.admin).await;
        assert!(
            status == StatusCode::UNPROCESSABLE_ENTITY
                || status == StatusCode::BAD_REQUEST
                || status == StatusCode::NOT_FOUND
        );
    }

    /// Open `sdy` read-only for inspection on the mock mounter.
    fn inspect_mount(app: &DriveApp) -> std::path::PathBuf {
        use crate::drives::mount::Mounter;
        let target = app._dir.path().join("mounts/foreign/sdy");
        app.mounter.mount("/dev/sdy", &target, true).unwrap();
        target
    }

    #[tokio::test]
    async fn releasing_an_inspected_drive_unmounts_it_once_and_is_idempotent() {
        use crate::drives::mount::Mounter;
        let app = drive_app();
        let target = inspect_mount(&app);
        let (status, body) = post(&app, "/api/v1/drives/sdy/release", &app.admin).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(!app.mounter.is_mounted(&target));
        assert!(!target.exists(), "the empty mount folder is removed");
        // A second release (already let go, or drive unplugged) is still fine.
        let (status, body) = post(&app, "/api/v1/drives/sdy/release", &app.admin).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(app.mounter.unmounts.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_failed_release_says_so_plainly_without_leaking_the_cause() {
        let app = drive_app();
        inspect_mount(&app);
        *app.mounter.fail_unmount.lock().unwrap() = true;
        let (status, body) = post(&app, "/api/v1/drives/sdy/release", &app.admin).await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        let message = body["error"].as_str().unwrap();
        assert!(message.starts_with("Luna couldn't finish closing this drive."));
        assert!(
            !message.contains("mock") && !message.contains("sdy"),
            "{message}"
        );
    }
}

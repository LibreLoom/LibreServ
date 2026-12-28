//! Luna Desktop core: session, Luna HTTP client, backup, sync, destination rules.

/// User-visible product name.
pub fn product_name() -> &'static str {
    "Luna Desktop"
}

/// Whether `LUNA_DESKTOP_PERF=1` is set: timing lines for the K journeys
/// (luna/perf/budgets.json) go to stderr.
pub fn perf_enabled() -> bool {
    std::env::var_os("LUNA_DESKTOP_PERF").is_some_and(|v| v == "1")
}

/// With perf on, print a start-up mark (journey K1): ms since this process
/// was started, from /proc (10 ms steps), so dynamic loading counts too.
pub fn perf_mark(what: &str) {
    if perf_enabled() {
        let since_exec = (|| {
            let stat = std::fs::read_to_string("/proc/self/stat").ok()?;
            let ticks: f64 = stat
                .rsplit_once(')')?
                .1
                .split_whitespace()
                .nth(19)?
                .parse()
                .ok()?;
            let up: f64 = std::fs::read_to_string("/proc/uptime")
                .ok()?
                .split_whitespace()
                .next()?
                .parse()
                .ok()?;
            // Linux reports start time in USER_HZ ticks, 100 per second.
            Some(((up - ticks / 100.0) * 1000.0).round() as i64)
        })();
        match since_exec {
            Some(ms) => eprintln!("luna-desktop: K1 {what} since_exec_ms={ms}"),
            None => eprintln!("luna-desktop: K1 {what}"),
        }
    }
}

/// Hand freed heap back to the system. A full sync pass builds and drops
/// maps of every file on both sides (tens of MB for 50,000 files); glibc
/// keeps that memory in its pools, so without this the idle app stays at its
/// peak size (journey K2).
pub fn trim_heap() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> i32;
        }
        // SAFETY: malloc_trim only releases free memory; it takes no pointers.
        unsafe {
            malloc_trim(0);
        }
    }
}

pub mod autostart;
pub mod backup;
#[cfg(target_os = "macos")]
pub mod bundle;
pub mod compat;
pub mod dest;
pub mod instance;
pub mod luna;
pub mod luna_url;
pub mod pairing;
pub mod paths;
pub mod rotate;
pub mod session;
pub mod sync;
pub mod tray;
#[cfg(windows)]
pub mod tray_win;
#[cfg_attr(not(windows), allow(dead_code))]
pub mod update;

/// Point the bundled GTK runtime at itself.
///
/// The Windows install ships its GTK stack next to the exe (DLLs in the
/// install dir, pixbuf loaders under `lib/gdk-pixbuf-2.0`, compiled schemas
/// under `share/glib-2.0/schemas`). GTK's own discovery only works when it was
/// installed into the same prefix it was built for — which an NSIS
/// install-anywhere layout is not — so the app sets the variables itself, at
/// startup, before GTK initializes. Anything already set wins (dev boxes keep
/// their own runtime). See the macOS variant below for the .app layout.
#[cfg(windows)]
pub fn ensure_runtime_env() {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let Some(dir) = exe.parent() else { return };
    let dir = dir.to_path_buf();

    let set = |key: &str, val: std::path::PathBuf| {
        if std::env::var_os(key).is_none() {
            unsafe { std::env::set_var(key, &val) };
        }
    };
    set(
        "GSETTINGS_SCHEMA_DIR",
        dir.join("share").join("glib-2.0").join("schemas"),
    );
    let pixbuf = dir.join("lib").join("gdk-pixbuf-2.0").join("2.10.0");
    set("GDK_PIXBUF_MODULEDIR", pixbuf.join("loaders"));
    // The cache sits beside the loaders directory, not inside it.
    set("GDK_PIXBUF_MODULE_FILE", pixbuf.join("loaders.cache"));
    // Bundled Adwaita/hicolor icon themes under share/icons.
    set("XDG_DATA_DIRS", dir.join("share"));
    // The loaders are DLLs in `lib/…` whose own dependencies live next to the
    // exe — Windows only searches the app dir and PATH, so prepend the dir.
    let mut path = dir.as_os_str().to_owned();
    if let Some(existing) = std::env::var_os("PATH") {
        path.push(";");
        path.push(existing);
    }
    unsafe { std::env::set_var("PATH", path) };
}

/// macOS `.app` bundle variant — the bundle ships GTK resources under
/// `Contents/Resources`, but the .app can live anywhere, so paths are
/// resolved at startup rather than baked in.
#[cfg(target_os = "macos")]
pub fn ensure_runtime_env() {
    bundle::setup_env();
}

/// No-op on platforms without a bundled runtime — GTK finds its runtime
/// from the system install.
#[cfg(not(any(windows, target_os = "macos")))]
pub fn ensure_runtime_env() {}

pub use luna_url::{LUNA_ADDRESS_PLACEHOLDER, normalize_luna_base_url};

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use dest::{ExistingJobs, LunaRef};
use serde::Serialize;

pub struct AppState {
    pub session: Mutex<Option<session::SessionData>>,
    pub backup_handles: Mutex<HashMap<String, backup::BackupHandle>>,
    pub backup_progress: Arc<Mutex<HashMap<String, backup::BackupProgress>>>,
    pub sync_handles: Mutex<HashMap<String, sync::SyncHandle>>,
    pub sync_progress: Arc<Mutex<HashMap<String, sync::SyncProgress>>>,
    /// Whether this app works with the signed-in Luna. `None` until Luna has
    /// answered; backup and sync only run while this is `Some(Compat::Ok)`.
    pub compat: Mutex<Option<compat::Compat>>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            session: Mutex::new(None),
            backup_handles: Mutex::new(HashMap::new()),
            backup_progress: Arc::new(Mutex::new(HashMap::new())),
            sync_handles: Mutex::new(HashMap::new()),
            sync_progress: Arc::new(Mutex::new(HashMap::new())),
            compat: Mutex::new(None),
        }
    }
}

fn require_session(state: &AppState) -> Result<session::SessionData, String> {
    state
        .session
        .lock()
        .map_err(|_| "Luna Desktop hit a problem. Quit it and open it again.".to_string())?
        .clone()
        .ok_or_else(|| "Connect to Luna first.".to_string())
}

/// Ask Luna whether this app and it work together. `Err` means Luna couldn't
/// be asked right now (unreachable) — not the same as incompatible.
fn ask_compat(base_url: &str) -> Result<compat::Compat, String> {
    let api = luna::health_api(base_url)?;
    Ok(compat::check(api, compat::CLIENT_API))
}

fn set_compat(state: &AppState, value: Option<compat::Compat>) {
    if let Ok(mut slot) = state.compat.lock() {
        *slot = value;
    }
}

/// The last answer from [`refresh_compat`]; `None` while unchecked.
pub fn current_compat(state: &AppState) -> Option<compat::Compat> {
    state.compat.lock().ok().and_then(|c| *c)
}

/// Backup and sync only start once Luna has confirmed it works with this app.
fn require_compatible(state: &AppState) -> Result<(), String> {
    match current_compat(state) {
        Some(compat::Compat::Ok) => Ok(()),
        Some(bad) => Err(compat::message(bad).unwrap_or_default().to_string()),
        None => Err(
            "Couldn't check that this app works with your Luna. Check that Luna is on and try again."
                .to_string(),
        ),
    }
}

/// Stop every running backup and sync without forgetting that they were on,
/// so they start again by themselves once Luna is reachable and compatible.
fn pause_all_jobs(state: &AppState) {
    if let Ok(mut handles) = state.backup_handles.lock() {
        for (_, h) in handles.drain() {
            h.stop();
        }
    }
    if let Ok(mut handles) = state.sync_handles.lock() {
        for (_, h) in handles.drain() {
            h.stop();
        }
    }
}

/// Ask the signed-in Luna again and act on the answer: incompatible pauses
/// all backup and sync, becoming compatible starts them. An unreachable Luna
/// keeps the last answer (jobs already report that themselves).
pub fn refresh_compat(state: &AppState) -> Option<compat::Compat> {
    let base_url = state.session.lock().ok()?.as_ref()?.base_url.clone();
    let before = current_compat(state);
    match ask_compat(&base_url) {
        Ok(now) => {
            set_compat(state, Some(now));
            if now != compat::Compat::Ok {
                pause_all_jobs(state);
            } else if before != Some(compat::Compat::Ok) {
                start_all_jobs(state);
            }
            Some(now)
        }
        Err(_) => before,
    }
}

/// Stop all backup and sync before the app closes itself (for an update).
pub fn stop_all_jobs(state: &AppState) {
    pause_all_jobs(state);
}

fn existing_jobs(skip_backup_id: Option<&str>, skip_sync_id: Option<&str>) -> ExistingJobs {
    let mut ex = ExistingJobs::default();
    for j in backup::load_jobs() {
        if skip_backup_id == Some(j.id.as_str()) {
            continue;
        }
        ex.backups.push(dest::ExistingBackup {
            sources: j.sources.iter().map(PathBuf::from).collect(),
            dest: LunaRef::normalized(&j.drive_id, &j.remote_path),
        });
    }
    for p in sync::load_pairs() {
        if skip_sync_id == Some(p.id.as_str()) {
            continue;
        }
        ex.syncs.push(dest::ExistingSync {
            local: PathBuf::from(&p.local_path),
            remote: LunaRef::normalized(&p.drive_id, &p.remote_path),
        });
    }
    ex
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SessionInfo {
    pub base_url: String,
    pub username: String,
    /// What the UI shows for this person; the username when none is set.
    pub display_name: String,
}

/// Result of trying to restore a saved sign-in at startup.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RestoreOutcome {
    Restored(SessionInfo),
    NoSession,
    /// Saved token no longer works; session cleared, Luna address kept for reconnect.
    AuthFailed {
        base_url: String,
    },
    Failed(String),
}

pub fn restore_session(state: &AppState) -> RestoreOutcome {
    let Some(saved) = session::load() else {
        rotate::clear();
        return RestoreOutcome::NoSession;
    };
    let active = rotate::install(&saved.base_url, &saved.username, &saved.token);
    match luna::auth_me_on_start(&saved.base_url, &saved.token) {
        Ok((username, _, display_name)) => {
            active.set_username(&username);
            set_compat(state, ask_compat(&saved.base_url).ok());
            let mut session_data = saved.clone();
            session_data.username = username.clone();
            session_data.token = rotate::current_token(&saved.base_url, &saved.token);
            if session_data.token != saved.token || session_data.username != saved.username {
                let _ = session::save(&session_data);
            }
            if let Ok(mut slot) = state.session.lock() {
                *slot = Some(session_data);
            }
            RestoreOutcome::Restored(SessionInfo {
                base_url: saved.base_url,
                username,
                display_name,
            })
        }
        Err(e) if luna::is_auth_failure(&e) => {
            let base_url = saved.base_url;
            rotate::clear();
            session::clear();
            if let Ok(mut slot) = state.session.lock() {
                *slot = None;
            }
            RestoreOutcome::AuthFailed { base_url }
        }
        Err(_) => {
            // Non-auth failure (e.g. offline, connection error, drive issue):
            // preserve the saved session so the user is NOT kicked back to the login page.
            set_compat(state, ask_compat(&saved.base_url).ok());
            if let Ok(mut slot) = state.session.lock() {
                *slot = Some(saved.clone());
            }
            RestoreOutcome::Restored(SessionInfo {
                base_url: saved.base_url,
                display_name: saved.username.clone(),
                username: saved.username,
            })
        }
    }
}

/// Sign in with a code started in Luna's Devices page (or typed under
/// Advanced). The first authenticated request redeems and rotates it.
pub fn login(state: &AppState, base_url: &str, code: &str) -> Result<SessionInfo, String> {
    let base_url = normalize_luna_base_url(base_url)?;
    let code = code.trim();
    if code.is_empty() {
        return Err("Enter the code from Luna.".into());
    }
    let found = ask_compat(&base_url)?;
    if let Some(msg) = compat::message(found) {
        return Err(msg.to_string());
    }
    let redeemed = luna::redeem_code(&base_url, code)?;
    let data = session::SessionData {
        base_url: base_url.clone(),
        username: redeemed.username.clone(),
        token: redeemed.token,
    };
    // Serialize saving and installing against logout cleanup: either the new
    // session is installed first (so delayed cleanup leaves it alone) or the
    // old cleanup finishes first.
    {
        let _guard = rotate::request_lock();
        session::save(&data)
            .map_err(|_| "Couldn't save your sign-in on this computer.".to_string())?;
        rotate::install(&data.base_url, &data.username, &data.token);
        *state
            .session
            .lock()
            .map_err(|_| "Luna Desktop hit a problem. Quit it and open it again.".to_string())? =
            Some(data.clone());
        set_compat(state, Some(found));
    }
    Ok(SessionInfo {
        base_url: data.base_url,
        username: data.username,
        display_name: redeemed.display_name,
    })
}

/// Stop all jobs and forget the sign-in in memory and in rotation state.
/// Does no keyring or disk I/O, so it is safe on the GTK main thread. The
/// returned generation is passed to [`finish_logout`] off the UI thread.
pub fn logout_local(state: &AppState) -> u64 {
    pause_all_jobs(state);
    if let Ok(mut s) = state.session.lock() {
        *s = None;
    }
    set_compat(state, None);
    rotate::clear();
    rotate::generation()
}

/// Delete saved credentials after [`logout_local`], unless a newer sign-in has
/// been installed since. Runs keyring and filesystem I/O, so call it on a
/// blocking thread.
pub fn finish_logout(generation: u64) -> Result<(), String> {
    let _guard = rotate::request_lock();
    if rotate::generation() == generation {
        session::clear();
    }
    Ok(())
}

pub fn logout(state: &AppState) -> Result<(), String> {
    let generation = logout_local(state);
    finish_logout(generation)
}

pub fn list_drives(state: &AppState) -> Result<Vec<luna::Drive>, String> {
    let s = require_session(state)?;
    luna::list_drives(&s.base_url, &s.token)
}

pub fn list_files(
    state: &AppState,
    drive_id: &str,
    path: &str,
) -> Result<Vec<luna::FileEntry>, String> {
    let s = require_session(state)?;
    luna::list_files(&s.base_url, &s.token, drive_id, path)
}

pub fn mkdir(state: &AppState, drive_id: &str, path: &str, private: bool) -> Result<(), String> {
    let s = require_session(state)?;
    luna::mkdir(&s.base_url, &s.token, drive_id, path, private)
}

pub fn save_backup_job(
    state: &AppState,
    job: backup::BackupJob,
) -> Result<backup::BackupJob, String> {
    let _ = require_session(state)?;
    let sources = dest::validate_local_dirs(&job.sources)?;
    let dest_ref = dest::validate_luna_folder(&job.drive_id, &job.remote_path)?;
    let existing = existing_jobs(Some(&job.id), None);
    dest::check_backup_against(&sources, &dest_ref, &existing)?;

    let mut jobs = backup::load_jobs();
    if let Some(idx) = jobs.iter().position(|j| j.id == job.id) {
        let running = jobs[idx].running;
        jobs[idx] = backup::BackupJob {
            running,
            ..job.clone()
        };
    } else {
        let mut j = job.clone();
        if j.id.is_empty() {
            j.id = unique_id();
        }
        if j.name.trim().is_empty() {
            j.name = if dest_ref.path.is_empty() {
                "Backup".into()
            } else {
                dest_ref
                    .path
                    .rsplit('/')
                    .next()
                    .unwrap_or("Backup")
                    .to_string()
            };
        }
        j.running = false;
        jobs.push(j.clone());
        backup::save_jobs(&jobs)?;
        return Ok(j);
    }
    backup::save_jobs(&jobs)?;
    Ok(jobs.into_iter().find(|j| j.id == job.id).unwrap())
}

pub fn delete_backup_job(state: &AppState, id: &str) -> Result<(), String> {
    if let Ok(mut handles) = state.backup_handles.lock()
        && let Some(h) = handles.remove(id)
    {
        h.stop();
    }
    let mut jobs = backup::load_jobs();
    jobs.retain(|j| j.id != id);
    backup::save_jobs(&jobs)
}

pub fn start_backup_job(state: &AppState, id: &str) -> Result<(), String> {
    let s = require_session(state)?;
    require_compatible(state)?;
    let mut jobs = backup::load_jobs();
    let job = jobs
        .iter_mut()
        .find(|j| j.id == id)
        .ok_or_else(|| "That backup was not found.".to_string())?;
    if state
        .backup_handles
        .lock()
        .map_err(|_| "Luna Desktop hit a problem. Quit it and open it again.".to_string())?
        .contains_key(id)
    {
        return Ok(());
    }
    let handle = backup::start_job(
        s.base_url.clone(),
        s.token.clone(),
        job.clone(),
        state.backup_progress.clone(),
    )?;
    job.running = true;
    backup::save_jobs(&jobs)?;
    state
        .backup_handles
        .lock()
        .map_err(|_| "Luna Desktop hit a problem. Quit it and open it again.".to_string())?
        .insert(id.to_string(), handle);
    Ok(())
}

pub fn stop_backup_job(state: &AppState, id: &str) -> Result<(), String> {
    if let Ok(mut handles) = state.backup_handles.lock()
        && let Some(h) = handles.remove(id)
    {
        h.stop();
    }
    let mut jobs = backup::load_jobs();
    if let Some(job) = jobs.iter_mut().find(|j| j.id == id) {
        job.running = false;
    }
    backup::save_jobs(&jobs)
}

pub fn save_sync_pair(state: &AppState, pair: sync::SyncPair) -> Result<sync::SyncPair, String> {
    let s = require_session(state)?;
    let remote = dest::validate_luna_folder(&pair.drive_id, &pair.remote_path)?;
    let mut pairs = sync::load_pairs();
    let basename = sync_pair_local_basename(&s, &remote, &pair, &pairs)?;
    let parent = PathBuf::from(&pair.local_parent);
    let local = dest::resolved_sync_local(&parent, &basename)?;
    let existing = existing_jobs(None, Some(&pair.id));
    dest::check_sync_against(&local, &remote, &existing)?;

    let mut saved = sync::SyncPair {
        id: if pair.id.is_empty() {
            unique_id()
        } else {
            pair.id.clone()
        },
        drive_id: remote.drive_id,
        remote_path: remote.path,
        local_parent: pair.local_parent,
        local_path: local.to_string_lossy().into_owned(),
        running: false,
    };
    if let Some(idx) = pairs.iter().position(|p| p.id == saved.id) {
        saved.running = pairs[idx].running;
        pairs[idx] = saved.clone();
    } else {
        pairs.push(saved.clone());
    }
    sync::save_pairs(&pairs)?;
    Ok(saved)
}

/// Local folder name under the chosen parent. Whole-drive syncs use the drive label.
/// When editing the same whole-drive sync in place, keep the existing local folder name
/// so a drive rename does not orphan files already synced.
fn sync_pair_local_basename(
    session: &session::SessionData,
    remote: &LunaRef,
    pair: &sync::SyncPair,
    pairs: &[sync::SyncPair],
) -> Result<String, String> {
    if !remote.path.is_empty() {
        return Ok(dest::sync_local_basename(&remote.path, ""));
    }
    if let Some(existing) = pairs.iter().find(|p| p.id == pair.id)
        && existing.drive_id == remote.drive_id
        && existing.remote_path.is_empty()
        && existing.local_parent == pair.local_parent
        && let Some(name) = Path::new(&existing.local_path).file_name()
    {
        let name = name.to_string_lossy();
        if !name.is_empty() {
            return Ok(name.into_owned());
        }
    }
    let drives = luna::list_drives(&session.base_url, &session.token)?;
    let label = drives
        .iter()
        .find(|d| d.id == remote.drive_id)
        .map(|d| d.label.as_str())
        .unwrap_or("Luna Drive");
    Ok(dest::sync_local_basename("", label))
}

pub fn delete_sync_pair(state: &AppState, id: &str) -> Result<(), String> {
    if let Ok(mut handles) = state.sync_handles.lock()
        && let Some(h) = handles.remove(id)
    {
        h.stop();
    }
    let mut pairs = sync::load_pairs();
    pairs.retain(|p| p.id != id);
    sync::save_pairs(&pairs)
}

pub fn start_sync_pair(state: &AppState, id: &str) -> Result<(), String> {
    let s = require_session(state)?;
    require_compatible(state)?;
    let mut pairs = sync::load_pairs();
    let pair = pairs
        .iter_mut()
        .find(|p| p.id == id)
        .ok_or_else(|| "That sync was not found.".to_string())?;
    if state
        .sync_handles
        .lock()
        .map_err(|_| "Luna Desktop hit a problem. Quit it and open it again.".to_string())?
        .contains_key(id)
    {
        return Ok(());
    }
    let handle = sync::start_pair(
        s.base_url.clone(),
        s.token.clone(),
        pair.clone(),
        state.sync_progress.clone(),
    )?;
    pair.running = true;
    sync::save_pairs(&pairs)?;
    state
        .sync_handles
        .lock()
        .map_err(|_| "Luna Desktop hit a problem. Quit it and open it again.".to_string())?
        .insert(id.to_string(), handle);
    Ok(())
}

pub fn stop_sync_pair(state: &AppState, id: &str) -> Result<(), String> {
    if let Ok(mut handles) = state.sync_handles.lock()
        && let Some(h) = handles.remove(id)
    {
        h.stop();
    }
    let mut pairs = sync::load_pairs();
    if let Some(p) = pairs.iter_mut().find(|p| p.id == id) {
        p.running = false;
    }
    sync::save_pairs(&pairs)
}

/// Start every configured backup and sync. Already-running jobs are skipped.
/// Call after sign-in / session restore so configured jobs stay active.
pub fn start_all_jobs(state: &AppState) {
    for job in backup::load_jobs() {
        let _ = start_backup_job(state, &job.id);
    }
    for pair in sync::load_pairs() {
        let _ = start_sync_pair(state, &pair.id);
    }
}

pub fn unique_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let t = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{t:x}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::thread;

    use session::test_env;

    fn spawn_drives_server(status: u16) -> (String, thread::JoinHandle<()>, Arc<AtomicBool>) {
        let body = if status == 200 {
            r#"{"id":"u1","username":"max","role":"admin"}"#
        } else {
            "null"
        };
        spawn_drives_server_with(status, body)
    }

    fn spawn_drives_server_with(
        auth_status: u16,
        auth_body: &'static str,
    ) -> (String, thread::JoinHandle<()>, Arc<AtomicBool>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let stop = Arc::new(AtomicBool::new(false));
        let stop2 = stop.clone();
        let handle = thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                if stop2.load(Ordering::Relaxed) {
                    break;
                }
                let mut buf = [0u8; 4096];
                let mut s = stream;
                let n = s.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let (code, body) = if req.contains("/api/v1/auth/me") {
                    (auth_status, auth_body.to_string())
                } else if req.contains("/api/v1/drives") {
                    (200, "[]".to_string())
                } else {
                    (404, "{}".to_string())
                };
                let resp = format!(
                    "HTTP/1.1 {code} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });
        (format!("http://127.0.0.1:{port}"), handle, stop)
    }

    /// A Luna that only answers `/api/v1/health` with `body` (status 200).
    fn spawn_health_server(body: &'static str) -> (String, Arc<AtomicBool>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let stop = Arc::new(AtomicBool::new(false));
        let stop2 = stop.clone();
        thread::spawn(move || {
            for mut s in listener.incoming().flatten() {
                if stop2.load(Ordering::Relaxed) {
                    break;
                }
                let mut buf = [0u8; 4096];
                let _ = s.read(&mut buf);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });
        (format!("http://127.0.0.1:{port}"), stop)
    }

    #[test]
    fn health_api_reads_what_luna_says() {
        let (base, stop) =
            spawn_health_server(r#"{"status":"ok","api":{"version":2,"oldest_supported":1}}"#);
        let api = luna::health_api(&base).unwrap().unwrap();
        assert_eq!((api.version, api.oldest_supported), (2, 1));
        stop.store(true, Ordering::Relaxed);
        let _ = std::net::TcpStream::connect(base.trim_start_matches("http://"));
    }

    #[test]
    fn login_refuses_a_luna_without_api_info() {
        let _g = test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        unsafe { std::env::set_var("LUNA_DESKTOP_DATA", dir.path()) };
        rotate::clear();
        let (base, stop) = spawn_health_server(r#"{"status":"ok"}"#);
        let state = AppState::default();
        let err = login(&state, &base, "code").unwrap_err();
        assert_eq!(
            err,
            "This Luna is too old for this app. An Admin can update Luna in Settings -> About -> System updates."
        );
        assert!(session::load().is_none());
        stop.store(true, Ordering::Relaxed);
        let _ = std::net::TcpStream::connect(base.trim_start_matches("http://"));
        unsafe { std::env::remove_var("LUNA_DESKTOP_DATA") };
    }

    #[test]
    fn jobs_do_not_start_until_luna_is_confirmed_compatible() {
        let state = AppState::default();
        *state.session.lock().unwrap() = Some(session::SessionData {
            base_url: "http://127.0.0.1:1".into(),
            username: "max".into(),
            token: "t".into(),
        });
        // Unchecked: refuse, with a plain reason.
        assert!(
            require_compatible(&state)
                .unwrap_err()
                .contains("Couldn't check")
        );
        for bad in [compat::Compat::LunaTooOld, compat::Compat::AppTooOld] {
            set_compat(&state, Some(bad));
            assert_eq!(
                require_compatible(&state).unwrap_err(),
                compat::message(bad).unwrap()
            );
            assert!(start_backup_job(&state, "x").is_err());
            assert!(start_sync_pair(&state, "x").is_err());
        }
        set_compat(&state, Some(compat::Compat::Ok));
        assert!(require_compatible(&state).is_ok());
        // Unreachable Luna on refresh keeps the last answer.
        assert_eq!(refresh_compat(&state), Some(compat::Compat::Ok));
    }

    #[test]
    fn restore_session_auth_failed_on_null_clears_token_keeps_url() {
        let _g = test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        unsafe { std::env::set_var("LUNA_DESKTOP_DATA", dir.path()) };
        rotate::clear();

        // lunad returns 200 with body null for an unknown or revoked token.
        let (base, handle, stop) = spawn_drives_server_with(200, "null");
        session::save(&session::SessionData {
            base_url: base.clone(),
            username: "max".into(),
            token: "bad-token".into(),
        })
        .unwrap();

        let state = AppState::default();
        let outcome = restore_session(&state);
        assert_eq!(
            outcome,
            RestoreOutcome::AuthFailed {
                base_url: base.clone()
            }
        );
        assert!(session::load().is_none());
        assert!(state.session.lock().unwrap().is_none());

        stop.store(true, Ordering::Relaxed);
        drop(handle);
        unsafe { std::env::remove_var("LUNA_DESKTOP_DATA") };
    }

    #[test]
    fn restore_session_auth_failed_on_401_clears_token_keeps_url() {
        let _g = test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        unsafe { std::env::set_var("LUNA_DESKTOP_DATA", dir.path()) };
        rotate::clear();

        let (base, handle, stop) = spawn_drives_server(401);
        session::save(&session::SessionData {
            base_url: base.clone(),
            username: "max".into(),
            token: "reused-token".into(),
        })
        .unwrap();

        let state = AppState::default();
        let outcome = restore_session(&state);
        assert_eq!(
            outcome,
            RestoreOutcome::AuthFailed {
                base_url: base.clone()
            }
        );
        assert!(session::load().is_none());
        assert!(state.session.lock().unwrap().is_none());

        stop.store(true, Ordering::Relaxed);
        drop(handle);
        unsafe { std::env::remove_var("LUNA_DESKTOP_DATA") };
    }

    #[test]
    fn restore_session_success_when_token_valid() {
        let _g = test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        unsafe { std::env::set_var("LUNA_DESKTOP_DATA", dir.path()) };
        rotate::clear();

        let (base, handle, stop) = spawn_drives_server(200);
        session::save(&session::SessionData {
            base_url: base.clone(),
            username: "max".into(),
            token: "good-token".into(),
        })
        .unwrap();

        let state = AppState::default();
        let outcome = restore_session(&state);
        assert_eq!(
            outcome,
            RestoreOutcome::Restored(SessionInfo {
                base_url: base.clone(),
                username: "max".into(),
                display_name: "max".into(),
            })
        );
        assert!(session::load().is_some());
        assert!(rotate::active_for(&base).is_some());

        stop.store(true, Ordering::Relaxed);
        drop(handle);
        rotate::clear();
        unsafe { std::env::remove_var("LUNA_DESKTOP_DATA") };
    }

    #[test]
    fn restore_session_asks_for_rotation_and_persists_the_new_token() {
        let _g = test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        unsafe { std::env::set_var("LUNA_DESKTOP_DATA", dir.path()) };
        rotate::clear();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let stop = Arc::new(AtomicBool::new(false));
        let stop2 = stop.clone();
        let handle = thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                if stop2.load(Ordering::Relaxed) {
                    break;
                }
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                if let Some(path) = req.strip_prefix("GET ") {
                    if path.starts_with("/api/v1/auth/me") {
                        assert!(
                            req.to_ascii_lowercase().contains("x-luna-rotate-token: 1"),
                            "app start must ask Luna to rotate the token"
                        );
                        let body = r#"{"id":"u1","username":"max"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Luna-Token-Rotation: rotated-token\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        continue;
                    }
                    if path.starts_with("/api/v1/health") {
                        let body = r#"{"status":"ok","api":{"version":2,"oldest_supported":1}}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        continue;
                    }
                }
                let body = "{}";
                let resp = format!(
                    "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        session::save(&session::SessionData {
            base_url: base.clone(),
            username: "max".into(),
            token: "old-token".into(),
        })
        .unwrap();

        let state = AppState::default();
        let outcome = restore_session(&state);
        assert!(matches!(outcome, RestoreOutcome::Restored(_)));
        assert_eq!(session::load().unwrap().token, "rotated-token");
        assert_eq!(rotate::current_token(&base, "old-token"), "rotated-token");

        stop.store(true, Ordering::Relaxed);
        drop(handle);
        rotate::clear();
        unsafe { std::env::remove_var("LUNA_DESKTOP_DATA") };
    }

    #[test]
    fn restore_session_does_not_kick_to_login_on_non_auth_failure() {
        let _g = test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        unsafe { std::env::set_var("LUNA_DESKTOP_DATA", dir.path()) };
        rotate::clear();

        // Mock server returns 500 (internal error, e.g. drive or database failure, NOT 401)
        let (base, handle, stop) = spawn_drives_server(500);
        session::save(&session::SessionData {
            base_url: base.clone(),
            username: "max".into(),
            token: "saved-token".into(),
        })
        .unwrap();

        let state = AppState::default();
        let outcome = restore_session(&state);
        // Must restore session, not kick to login or auth_failed!
        assert_eq!(
            outcome,
            RestoreOutcome::Restored(SessionInfo {
                base_url: base.clone(),
                username: "max".into(),
                display_name: "max".into(),
            })
        );
        assert!(session::load().is_some());

        stop.store(true, Ordering::Relaxed);
        drop(handle);
        rotate::clear();
        unsafe { std::env::remove_var("LUNA_DESKTOP_DATA") };
    }
}

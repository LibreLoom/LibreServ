const SLOT_MARK: &[u8; 16] = b"LUNA-VERSION-V1:";
const SLOT_VERSION_LEN: usize = 64;
const SLOT_LEN: usize = SLOT_MARK.len() + SLOT_VERSION_LEN;

/// The version lives in a fixed-size slot of the binary: a marker, then up to
/// 64 bytes of version padded with NULs. A normal build fills it from
/// `luna/VERSION` (strict semver, checked by build.rs). The release build
/// (`LUNA_VERSION_PATCH` set) leaves it empty and the release tool writes the
/// version into the finished binary, so a new version relinks nothing and
/// recompiles nothing.
#[used]
static VERSION_SLOT: [u8; SLOT_LEN] = version_slot(env!("LUNA_VERSION"));

const fn version_slot(version: &str) -> [u8; SLOT_LEN] {
    let v = version.as_bytes();
    assert!(v.len() <= SLOT_VERSION_LEN, "version longer than its slot");
    let mut out = [0u8; SLOT_LEN];
    let mut i = 0;
    while i < SLOT_MARK.len() {
        out[i] = SLOT_MARK[i];
        i += 1;
    }
    let mut j = 0;
    while j < v.len() {
        out[SLOT_MARK.len() + j] = v[j];
        j += 1;
    }
    out
}

/// lunad's version (see [`VERSION_SLOT`]).
pub fn version() -> &'static str {
    static V: std::sync::OnceLock<&'static str> = std::sync::OnceLock::new();
    V.get_or_init(|| {
        // Volatile: the compiler must not fold the slot's build-time bytes in,
        // because a release build patches them after linking.
        // SAFETY: the pointer is to a live static of exactly SLOT_LEN bytes.
        let slot: [u8; SLOT_LEN] = unsafe { std::ptr::read_volatile(&raw const VERSION_SLOT) };
        let v = &slot[SLOT_MARK.len()..];
        let end = v.iter().position(|&b| b == 0).unwrap_or(v.len());
        match std::str::from_utf8(&v[..end]) {
            Ok(s) if !s.is_empty() => Box::leak(s.to_owned().into_boxed_str()),
            _ => "unpatched",
        }
    })
}

pub mod access;
pub mod api;
pub mod auth;
pub mod backup;
pub mod budget;
pub mod clock;
pub mod config;
pub mod datadir;
pub mod db;
pub mod dev_mock;
pub mod drives;
pub mod files;
pub mod geoip;
pub mod hibp;
pub mod jobs;
pub mod mailbak;
pub mod net;
pub mod notices;
pub mod office;
pub mod packs;
pub mod password;
pub mod perf;
pub mod photos;
pub mod private;
pub mod rate_limit;
pub mod sandbox;
pub mod search_query;
pub mod secrets;
pub mod system;
#[cfg(test)]
pub(crate) mod testutil;
pub mod time;
use std::sync::{Arc, Mutex, MutexGuard};

use rusqlite::Connection;

use crate::drives::DriveManager;

pub type DavHandler = dav_server::DavHandler;

/// Luna's main database connection behind a mutex that survives a panic.
///
/// A plain `Mutex` stays poisoned after any thread panics while holding it,
/// and every later request would fail until lunad restarts — which a user
/// can't do from the UI. `lock` instead rolls back whatever transaction the
/// panicking thread left open and hands the connection on. SQLite keeps the
/// file consistent on its own; only the half-done work is dropped.
pub struct Db(
    Mutex<Connection>,
    Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    Arc<Mutex<std::collections::HashSet<String>>>,
    // The daemon's data folder, for background work (copy and move jobs)
    // that has only the database in hand. Unset in some tests.
    std::sync::OnceLock<std::path::PathBuf>,
);

impl Db {
    pub fn new(conn: Connection) -> Self {
        Self(
            Mutex::new(conn),
            Mutex::default(),
            Arc::default(),
            std::sync::OnceLock::new(),
        )
    }

    /// Remember the data folder once, at startup.
    pub fn set_data_dir(&self, dir: &std::path::Path) {
        let _ = self.3.set(dir.to_path_buf());
    }

    /// The data folder, if startup recorded it.
    pub fn data_dir(&self) -> Option<&std::path::Path> {
        self.3.get().map(|p| p.as_path())
    }

    /// The drive's mutation lock. Whoever changes files or trash on a drive
    /// holds it from the check through the change, so two writers to the same
    /// item queue instead of interleaving, while the database lock stays
    /// free for everyone else. Always take it BEFORE the database lock.
    pub fn drive_lock(&self, drive_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.1.lock().unwrap_or_else(|p| p.into_inner());
        locks.entry(drive_id.to_string()).or_default().clone()
    }

    /// Backups that are copying, or held by a restore, delete or key move, in
    /// this database. Kept per database so two databases never block each other.
    pub(crate) fn backup_holds(&self) -> &Arc<Mutex<std::collections::HashSet<String>>> {
        &self.2
    }

    /// Never returns `Err` — the `LockResult` shape keeps existing call sites
    /// unchanged.
    pub fn lock(&self) -> std::sync::LockResult<MutexGuard<'_, Connection>> {
        Ok(self.0.lock().unwrap_or_else(|poisoned| {
            tracing::error!("recovering the database lock after a panic");
            self.0.clear_poison();
            let conn = poisoned.into_inner();
            if !conn.is_autocommit() {
                let _ = conn.execute_batch("ROLLBACK");
            }
            conn
        }))
    }
}

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Db>,
    pub drive_manager: Arc<DriveManager>,
    pub job_manager: Arc<crate::jobs::JobManager>,
    pub photos: Arc<crate::photos::photos_indexer::PhotosIndexer>,
    pub auth: Arc<crate::auth::AuthService>,
    pub connect: Arc<crate::net::connect::ConnectService>,
    pub login_limiter: Arc<crate::rate_limit::RateLimiter>,
    /// Public invitation lookup and redemption, per client address.
    pub invite_limiter: Arc<crate::rate_limit::RateLimiter>,
    /// "Is this password in a breach?" lookups made while someone types a new
    /// password. Looser than login: one lookup per field, not per guess.
    pub password_check_limiter: Arc<crate::rate_limit::RateLimiter>,
    /// Wrong passwords on an encrypted drive: per user, per drive.
    pub unlock_guard: Arc<crate::rate_limit::UnlockGuard>,
    pub dav_limiter: Arc<crate::rate_limit::RateLimiter>,
    pub share_limiter: Arc<crate::rate_limit::RateLimiter>,
    pub public_upload_limiter: Arc<crate::rate_limit::RateLimiter>,
    /// Unauthenticated form answers (`POST /s/{token}/respond`).
    pub form_respond_limiter: Arc<crate::rate_limit::RateLimiter>,
    /// One form's answers, from every address together — a flood cannot spend
    /// the form's `maxResponses` budget and close it for real respondents.
    pub form_submit_limiter: Arc<crate::rate_limit::RateLimiter>,
    /// One form's uploads, from every address together. Keyed by a hash of
    /// the form's drive and path, never the raw location.
    pub form_upload_limiter: Arc<crate::rate_limit::RateLimiter>,
    /// Upload requests one address may start per minute, across every form.
    pub form_upload_ip_limiter: Arc<crate::rate_limit::RateLimiter>,
    /// Answers reads one signed-in manager may make per minute.
    pub form_read_limiter: Arc<crate::rate_limit::RateLimiter>,
    /// Public `/s/` page, picture, and API requests, per client address.
    pub public_asset_ip_limiter: Arc<crate::rate_limit::RateLimiter>,
    /// Public `/s/` requests through one link, from every address together.
    pub public_asset_link_limiter: Arc<crate::rate_limit::RateLimiter>,
    pub share_auth: Arc<crate::rate_limit::ShareAuthGuard>,
    pub data_dir: std::path::PathBuf,
    pub updates: std::sync::Arc<crate::system::updates::UpdateService>,
    pub health_cache: crate::system::system_health::HealthCache,
    pub ram_cache: crate::drives::ram_cache::RamCache,
    pub last_io_activity: std::sync::Arc<std::sync::atomic::AtomicI64>,
    /// Last request that looked like a person using Luna (not a poll or job).
    pub last_human_activity: std::sync::Arc<std::sync::atomic::AtomicI64>,
    /// Requests and background jobs currently doing work that a restart
    /// should not interrupt.
    pub active_work: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    /// Last wall-clock minute already counted in the quiet-hours history.
    pub activity_recorded_minute: std::sync::Arc<std::sync::atomic::AtomicI64>,
    pub scrub_running: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// Reads whole drives into the file index so search finds every folder.
    pub search_index: Arc<crate::files::search_indexer::SearchIndexer>,
    pub collab: std::sync::Arc<crate::office::collab::CollabHub>,
    pub office_docs: std::sync::Arc<crate::office::office_docs::OfficeDocHub>,
    /// Drive erase previews and runs, in memory (`drives::format`).
    pub format: Arc<crate::drives::format::FormatService>,
}

impl AppState {
    pub fn new(
        conn: Connection,
        drive_manager: Arc<DriveManager>,
        data_dir: &std::path::Path,
    ) -> Self {
        crate::sandbox::disable_daemon_core_dumps().expect("disable daemon core dumps");
        private::install();
        // After a boot every encrypted drive is disconnected; after a
        // daemon-only restart one stays open only if mapper, mount and marker
        // agree.
        if let Err(e) = crate::drives::crypt::vault::startup(&conn, &drive_manager) {
            tracing::warn!(error = %e, "could not settle encrypted drives at startup");
        }
        let db = Arc::new(crate::Db::new(conn));
        db.set_data_dir(data_dir);
        let secret =
            crate::secrets::ensure_jwt_secret(data_dir, &db.lock().unwrap()).expect("jwt secret");
        let auth = Arc::new(crate::auth::AuthService::new(
            db.clone(),
            secret,
            data_dir.to_path_buf(),
        ));
        {
            let conn = db.lock().unwrap_or_else(|e| e.into_inner());
            if let Err(e) = crate::photos::faces::ensure_house_schema(&conn) {
                tracing::warn!(error = %e, "could not prepare people tables");
            }
            crate::photos::faces::set_runtime_enabled(crate::photos::faces::enabled_in_db(&conn));
        }
        let search_index = crate::files::search_indexer::SearchIndexer::start();
        search_index.set_house_db(db.clone());
        let photos =
            crate::photos::photos_indexer::PhotosIndexer::start_with_catalog(search_index.clone());
        photos.set_house_db(db.clone());
        let job_manager = Arc::new(crate::jobs::JobManager::new(db.clone(), photos.clone()));
        let updates = Arc::new(crate::system::updates::UpdateService::from_db(
            &db.lock().unwrap(),
            data_dir,
        ));
        Self {
            db: db.clone(),
            drive_manager,
            job_manager,
            photos,
            auth,
            connect: Arc::new(crate::net::connect::ConnectService::new(
                data_dir,
                std::env::var("LUNA_CONNECT_URL").ok(),
            )),
            login_limiter: Arc::new(crate::rate_limit::RateLimiter::new(
                db.clone(),
                std::time::Duration::from_secs(300),
                10,
            )),
            invite_limiter: Arc::new(crate::rate_limit::RateLimiter::new(
                db.clone(),
                std::time::Duration::from_secs(60),
                30,
            )),
            password_check_limiter: Arc::new(crate::rate_limit::RateLimiter::new(
                db.clone(),
                std::time::Duration::from_secs(60),
                30,
            )),
            unlock_guard: Arc::new(crate::rate_limit::UnlockGuard::new(db.clone())),
            dav_limiter: Arc::new(crate::rate_limit::RateLimiter::new(
                db.clone(),
                std::time::Duration::from_secs(300),
                10,
            )),
            share_limiter: Arc::new(crate::rate_limit::RateLimiter::new(
                db.clone(),
                std::time::Duration::from_secs(60),
                5,
            )),
            // Guest album uploads (token in URL): keep abuse off the USB-backed indexer.
            public_upload_limiter: Arc::new(crate::rate_limit::RateLimiter::new(
                db.clone(),
                std::time::Duration::from_secs(60),
                20,
            )),
            // Per-address form work. This is deliberately looser than the
            // per-form budget: one school or office NAT must be able to send
            // a class's answers, while the form bucket still bounds a flood.
            form_respond_limiter: Arc::new(crate::rate_limit::RateLimiter::new(
                db.clone(),
                std::time::Duration::from_secs(60),
                crate::api::form_limits::submit_per_minute().saturating_mul(2),
            )),
            // A whole form's answer budget per minute, from every address
            // together. A real classroom stays far below it; a rotating-IP
            // flood cannot outrun it.
            form_submit_limiter: Arc::new(crate::api::form_limits::limiter(
                db.clone(),
                crate::api::form_limits::submit_per_minute(),
            )),
            // Uploads are separate from answers: one form's files, one
            // address's files across every form, and the manager reads.
            form_upload_limiter: Arc::new(crate::api::form_limits::limiter(
                db.clone(),
                crate::api::form_limits::form_upload_per_minute(),
            )),
            form_upload_ip_limiter: Arc::new(crate::api::form_limits::limiter(
                db.clone(),
                crate::api::form_limits::form_upload_ip_per_minute(),
            )),
            form_read_limiter: Arc::new(crate::api::form_limits::limiter(
                db.clone(),
                crate::api::form_limits::response_reads_per_user_per_minute(),
            )),
            // Every public `/s/` request, before its handler or body runs.
            public_asset_ip_limiter: Arc::new(crate::api::form_limits::limiter(
                db.clone(),
                crate::api::form_limits::public_asset_requests_per_minute(),
            )),
            public_asset_link_limiter: Arc::new(crate::api::form_limits::limiter(
                db.clone(),
                crate::api::form_limits::public_link_requests_per_minute(),
            )),
            share_auth: Arc::new(crate::rate_limit::ShareAuthGuard::new(db)),
            data_dir: data_dir.to_path_buf(),
            updates,
            health_cache: crate::system::system_health::HealthCache::default(),
            ram_cache: crate::drives::ram_cache::RamCache::new(),
            last_io_activity: Arc::new(std::sync::atomic::AtomicI64::new(0)),
            last_human_activity: Arc::new(std::sync::atomic::AtomicI64::new(0)),
            active_work: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            activity_recorded_minute: Arc::new(std::sync::atomic::AtomicI64::new(0)),
            scrub_running: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            search_index,
            collab: Arc::new(crate::office::collab::CollabHub::new()),
            office_docs: Arc::new(crate::office::office_docs::OfficeDocHub::new()),
            format: Arc::new(crate::drives::format::FormatService::default()),
        }
    }

    pub fn with_connect(mut self, connect: Arc<crate::net::connect::ConnectService>) -> Self {
        self.connect = connect;
        self
    }

    pub fn with_updates(mut self, updates: Arc<crate::system::updates::UpdateService>) -> Self {
        self.updates = updates;
        self
    }

    pub fn touch_io_activity(&self) {
        self.last_io_activity
            .store(crate::db::now_unix(), std::sync::atomic::Ordering::Relaxed);
    }

    pub fn touch_human_activity(&self) {
        self.last_human_activity
            .store(crate::db::now_unix(), std::sync::atomic::Ordering::Relaxed);
    }

    /// Count work that a system update should let finish before restarting.
    pub fn begin_work(&self) -> WorkGuard {
        self.active_work
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        WorkGuard {
            active: self.active_work.clone(),
        }
    }
}

/// Keeps an in-flight request or job counted until it finishes.
pub struct WorkGuard {
    active: std::sync::Arc<std::sync::atomic::AtomicUsize>,
}

impl Drop for WorkGuard {
    fn drop(&mut self) {
        self.active
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// A request that looks like somebody using Luna, rather than a poll, a
/// background job or a device sync. Quiet hours learn from these only.
pub fn is_human_activity_path(method: &str, path: &str) -> bool {
    const NOT_HUMAN: [&str; 16] = [
        "/dav/",
        "/api/v1/jobs",
        "/api/v1/uploads",
        "/api/v1/system/updates",
        "/api/v1/system/health",
        "/api/v1/me/notices",
        "/api/v1/connect/",
        "/api/v1/network/status",
        "/api/v1/setup",
        "/api/v1/auth/me",
        "/api/v1/health",
        "/api/v1/drives/detected",
        "/api/v1/drives/health",
        "/api/v1/me/access",
        "/api/v1/me/recents",
        "/api/v1/backups",
    ];
    if NOT_HUMAN.iter().any(|prefix| path.starts_with(prefix)) {
        return false;
    }
    if path.starts_with("/s/") || is_io_path(path) {
        return true;
    }
    if !matches!(method, "GET" | "HEAD" | "OPTIONS") {
        return true;
    }
    path.starts_with("/api/v1/office/")
        || path.starts_with("/api/v1/forms")
        || path.starts_with("/api/v1/photos")
        || path.starts_with("/api/v1/drives/")
}

/// Requests that move file data or hold a long-lived session. They count as
/// work until their handler returns, and keep the nightly scrub from starting.
pub fn is_work_path(path: &str) -> bool {
    is_io_path(path) || path.starts_with("/api/v1/office/") || path.starts_with("/eurooffice/")
}

/// Does a request path move or read file data? Such requests keep the nightly
/// scrub from starting. Matches whole path prefixes: a folder that merely has
/// `/files` in its name (`/api/v1/me/files-backup`) is not file traffic.
pub fn is_io_path(path: &str) -> bool {
    const PREFIXES: [&str; 4] = ["/api/v1/uploads", "/api/v1/jobs", "/s/", "/dav/"];
    if PREFIXES.iter().any(|p| path.starts_with(p)) {
        return true;
    }
    // /api/v1/drives/{id}/files[/...]
    path.strip_prefix("/api/v1/drives/")
        .and_then(|rest| rest.split_once('/'))
        .is_some_and(|(_, tail)| tail == "files" || tail.starts_with("files/"))
}

#[cfg(test)]
mod io_path_tests {
    use super::is_io_path;

    #[test]
    fn counts_file_webdav_upload_job_and_share_traffic() {
        for path in [
            "/api/v1/drives/d1/files",
            "/api/v1/drives/d1/files/content",
            "/api/v1/uploads/abc",
            "/api/v1/jobs",
            "/s/token/file",
            "/dav/d1/photos/a.jpg",
        ] {
            assert!(is_io_path(path), "{path}");
        }
    }

    #[test]
    fn ignores_everything_else() {
        for path in [
            "/api/v1/auth/me",
            "/api/v1/me/files-backup",
            "/api/v1/drives/d1/filesystem",
            "/api/v1/drives",
            "/home/files",
            "/davinci",
        ] {
            assert!(!is_io_path(path), "{path}");
        }
    }
}

#[cfg(test)]
mod db_lock_tests {
    use super::*;

    #[test]
    fn lock_recovers_after_a_panic_mid_transaction() {
        let db = Arc::new(Db::new(Connection::open_in_memory().unwrap()));
        db.lock()
            .unwrap()
            .execute_batch("CREATE TABLE t (v INTEGER)")
            .unwrap();
        let d2 = db.clone();
        let crashed = std::thread::spawn(move || {
            let conn = d2.lock().unwrap();
            conn.execute_batch("BEGIN; INSERT INTO t VALUES (1);")
                .unwrap();
            panic!("simulated crash while holding the lock");
        })
        .join();
        assert!(crashed.is_err());

        let conn = db.lock().expect("a panic must not leave the lock unusable");
        assert!(
            conn.is_autocommit(),
            "the half-done transaction is rolled back"
        );
        let rows: i64 = conn
            .query_row("SELECT count(*) FROM t", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 0);
        conn.execute_batch("INSERT INTO t VALUES (2)").unwrap();
    }
}

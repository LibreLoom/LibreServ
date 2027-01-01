// Owned by task C2.
//! When each email backup syncs, and which one runs now.
//!
//! The scheduler wakes once a minute and walks the `mailbaks` registry of
//! every mounted drive. A backup is due when its own file says so: the file's
//! `meta` holds the schedule, the pause, the last finished sync and the
//! problem from the last run, so a settings change takes effect without a
//! restart. The registry copy only spares opening every file every minute.
//!
//! One sync runs at a time on a Luna. A mailbox connection plus a stream of
//! short SQLite commits would starve the files and photos people are using,
//! so a due backup waits for the current one to finish and the next tick
//! picks it up. A manual `POST /sync` comes through the same lane
//! ([`sync_now`]) and takes its turn rather than opening a second connection.
//!
//! A failed run is recorded in the drive registry (`ok`, `error`, `paused` or
//! `reconnect`) and retried after [`RETRY`]; a run that needs the person to
//! sign in again is not retried until the file stops asking for it. A drive
//! seen for the first time in this process is scanned once, so a registry lost
//! with a microdb rebuilds from the files themselves.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use tracing::{debug, info, warn};

use crate::jobs::{JobError, JobManager};
use crate::mailbak::errors::MailbakError;
use crate::mailbak::registry::{self, Entry};
use crate::mailbak::store::Store;
use crate::mailbak::sync::{self, SyncContext, SyncResult};

/// How often the scheduler looks for a due backup. A schedule's shortest
/// step is 15 minutes, so a minute of slack changes nothing a person notices.
pub const TICK: Duration = Duration::from_secs(60);

/// How long a failed run waits before the same backup tries again. A failed
/// sync does not move `last_sync_at`, so without this a backup that has never
/// finished would retry on every tick.
pub const RETRY: Duration = Duration::from_secs(15 * 60);

/// The scheduler of this Luna process. [`spawn`] uses it to let `/status` ask
/// [`running`] and [`next_run`] without threading a handle through every
/// route; a manual sync fills the same map before the periodic loop starts.
static SHARED: OnceLock<Shared> = OnceLock::new();
static NUDGE: OnceLock<Arc<tokio::sync::Notify>> = OnceLock::new();

fn shared() -> &'static Shared {
    SHARED.get_or_init(Shared::default)
}

fn nudge_notify() -> &'static Arc<tokio::sync::Notify> {
    NUDGE.get_or_init(|| Arc::new(tokio::sync::Notify::new()))
}

/// Wake the scheduler after a backup is added, changed, moved or removed so it
/// does not wait for its idle recheck.
pub fn nudge() {
    nudge_notify().notify_one();
}

/// A backup's identity in the scheduler's memory. The file id is not enough:
/// a copy at another path is a separate backup with its own run and plan.
fn run_key(drive_id: &str, rel_path: &str) -> String {
    format!("{drive_id}\0{rel_path}")
}

/// Is a sync running for this backup right now?
///
/// `/status` asks this per file: a sync of another backup does not make this
/// one busy, it only makes it wait for its turn.
pub fn running(drive_id: &str, rel_path: &str) -> bool {
    shared().is_running_for(&run_key(drive_id, rel_path))
}

/// When this backup is next due, in unix seconds, as the scheduler last
/// planned it. `None` for a backup that never runs (paused, waiting to sign
/// in, or on `manual`), and until the scheduler has seen the file once.
///
/// [`next_run_after`] answers the same question from the file's own settings,
/// which is what the status route uses before the first tick.
pub fn next_run(drive_id: &str, rel_path: &str) -> Option<i64> {
    shared().next_for(&run_key(drive_id, rel_path))
}

/// The next time a backup with this last sync and schedule is due.
///
/// A backup that has never finished is due now. `manual` and an unknown
/// schedule never fall due.
pub fn next_run_after(last_sync_at: Option<i64>, schedule: &str, now: i64) -> Option<i64> {
    interval(schedule).map(|seconds| last_sync_at.map_or(now, |at| at.saturating_add(seconds)))
}

/// How many seconds between runs, for the schedule strings the file and the
/// registry share. `None` means "only when asked".
fn interval(schedule: &str) -> Option<i64> {
    match schedule {
        "15m" => Some(15 * 60),
        "1h" => Some(60 * 60),
        "6h" => Some(6 * 60 * 60),
        "1d" => Some(24 * 60 * 60),
        _ => None,
    }
}

/// The scheduler's memory for one process.
#[derive(Clone, Default)]
struct Shared {
    /// The backup syncing right now, by drive and path. One at a time, everywhere.
    running: Arc<Mutex<Option<String>>>,
    /// When each backup is next due, by drive and path, for `/status`.
    plans: Arc<Mutex<HashMap<String, Plan>>>,
}

/// Gives the one-sync slot back when the closure leaves, including on unwind.
///
/// `jobs::spawn_mailbak_sync` catches a panic so the job row is written, but it
/// cannot release this slot: the release lives in the closure it wrapped, which
/// never reaches its own end after a panic. Holding the slot in a guard makes
/// the panic path release it too.
struct SlotGuard {
    shared: Shared,
    key: String,
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        self.shared.end(&self.key);
    }
}

/// One backup's next planned run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Plan {
    at: i64,
    /// This is a retry after a failure, not the schedule. A shorter schedule
    /// must not pull it forward while the failure is still fresh.
    retry: bool,
}

impl Shared {
    fn try_begin(&self, key: &str) -> bool {
        let mut running = lock(&self.running);
        if running.is_some() {
            return false;
        }
        *running = Some(key.to_string());
        true
    }

    fn end(&self, key: &str) {
        let mut running = lock(&self.running);
        if running.as_deref() == Some(key) {
            *running = None;
            drop(running);
            nudge();
        }
    }

    /// How long the scheduler can sleep before it next has work: the earliest
    /// planned run, capped at the idle recheck so a changed file is noticed
    /// even without an explicit nudge.
    fn next_wait(&self) -> Duration {
        const IDLE_RECHECK: Duration = Duration::from_secs(15 * 60);
        let now = crate::db::now_unix();
        let plans = lock(&self.plans);
        if plans.is_empty() {
            return IDLE_RECHECK;
        }
        let earliest = plans.values().map(|plan| plan.at).min().unwrap_or(now);
        let secs = earliest.saturating_sub(now) as u64;
        Duration::from_secs(secs.clamp(1, IDLE_RECHECK.as_secs()))
    }

    fn is_running(&self) -> bool {
        lock(&self.running).is_some()
    }

    fn is_running_for(&self, key: &str) -> bool {
        lock(&self.running).as_deref() == Some(key)
    }

    fn plan(&self, key: &str) -> Option<Plan> {
        lock(&self.plans).get(key).copied()
    }

    fn set_plan(&self, key: &str, plan: Option<Plan>) {
        let mut plans = lock(&self.plans);
        match plan {
            Some(plan) => {
                plans.insert(key.to_string(), plan);
            }
            None => {
                plans.remove(key);
            }
        }
    }

    fn next_for(&self, key: &str) -> Option<i64> {
        self.plan(key).map(|plan| plan.at)
    }

    /// When this backup is due, and remember it for `/status`.
    ///
    /// A stored retry wins over the schedule until it passes; otherwise the
    /// earlier of the schedule and the stored time wins, so shortening the
    /// schedule takes effect at once.
    fn planned(&self, key: &str, last_sync_at: Option<i64>, seconds: i64, now: i64) -> i64 {
        let scheduled = last_sync_at.map_or(now, |at| at.saturating_add(seconds));
        let stored = self.plan(key);
        let retry = stored.is_some_and(|plan| plan.retry);
        let at = match stored {
            Some(plan) if retry => plan.at,
            Some(plan) => scheduled.min(plan.at),
            None => scheduled,
        };
        self.set_plan(key, Some(Plan { at, retry }));
        at
    }
}

/// One registered backup that is ready to run.
#[derive(Debug, Clone)]
struct Due {
    drive_id: String,
    root: PathBuf,
    file_id: String,
    rel_path: String,
    created_by: String,
    schedule: String,
    due_at: i64,
}

impl Due {
    fn path(&self) -> PathBuf {
        backup_path(&self.root, &self.rel_path)
    }
}

/// The real on-disk path for a registry row. A backup inside a private folder
/// is stored under that item's `.luna-...` name; the row keeps the path people
/// see. Every filesystem access must translate it, as the file layer does.
fn backup_path(root: &Path, rel_path: &str) -> PathBuf {
    root.join(crate::private::disk_rel(root, rel_path))
}

/// How a run fetches a backup. The daemon uses [`sync::sync_file`]; the
/// tests replace it so a tick can be checked without a mail server.
type RunFn = Arc<
    dyn Fn(&Path, &str, &str, &Arc<AtomicBool>) -> Result<SyncResult, MailbakError> + Send + Sync,
>;

#[derive(Clone)]
struct Scheduler {
    db: Arc<crate::Db>,
    data_dir: PathBuf,
    jobs: Arc<JobManager>,
    shared: Shared,
    runner: RunFn,
    /// Drives whose registry this process has already rebuilt.
    rebuilt: Arc<Mutex<HashSet<String>>>,
}

/// Start the once-a-minute scheduler on the daemon's runtime.
///
/// The handle belongs in the daemon's background task list, like the drive
/// backup loop: dropping the runtime stops the tick.
pub fn spawn(state: &crate::AppState) -> tokio::task::JoinHandle<()> {
    let scheduler = Scheduler::new(
        state.db.clone(),
        state.data_dir.clone(),
        state.job_manager.clone(),
    );
    tokio::spawn(async move {
        loop {
            let tick = scheduler.clone();
            // The tick opens files and registries. It runs off the async
            // workers, and the loop waits for it, so two ticks never overlap.
            let _ = tokio::task::spawn_blocking(move || tick.tick()).await;
            let wait = if scheduler.shared.is_running() {
                Duration::from_secs(5 * 60)
            } else {
                scheduler.shared.next_wait()
            };
            tokio::select! {
                _ = crate::clock::sleep(wait) => {}
                _ = nudge_notify().notified() => {}
                _ = crate::drives::flusher::drives_changed() => {}
            }
        }
    })
}

/// Start one backup now, because the person asked, instead of waiting for its
/// turn in the schedule. Returns as soon as the run is queued; `/status`
/// reports it from there.
///
/// `Busy` means another backup is syncing on this Luna. The caller supplies
/// the account that owns the backup (the registry's `created_by`), which is
/// what the jobs list shows.
pub fn sync_now(
    state: &crate::AppState,
    drive_id: &str,
    rel_path: &str,
    file_id: &str,
    created_by: &str,
) -> Result<(), MailbakError> {
    let root = {
        let conn = state
            .db
            .lock()
            .map_err(|_| MailbakError::Internal("the drive list is busy".into()))?;
        let drive = crate::db::get_drive(&conn, drive_id)
            .map_err(|err| MailbakError::Internal(err.to_string()))?
            .ok_or_else(|| MailbakError::Internal(format!("there is no drive {drive_id}")))?;
        if drive.mount_point.is_empty() {
            return Err(MailbakError::Internal(
                "this email backup's drive is not connected".into(),
            ));
        }
        PathBuf::from(drive.mount_point)
    };
    let Some(rel_path) = registry::clean_rel(rel_path) else {
        return Err(MailbakError::Internal(
            "this email backup path is not valid".into(),
        ));
    };
    let store = Store::open_readonly(&backup_path(&root, &rel_path))?;
    match store.state()? {
        "setup" => return Err(MailbakError::NotSetUp),
        "reconnect" => return Err(MailbakError::NeedsReconnect),
        _ => {}
    }
    let settings = store.settings()?;
    // A manual sync of a backup whose registry row was lost (a copy, or a
    // fresh drive) puts the row back for the periodic tick.
    if let Ok(conn) = crate::drives::drive_db::open(&root)
        && registry::register(&conn, file_id, &rel_path, created_by).is_ok()
    {
        crate::drives::ram_cache::note_drive_write(drive_id);
    }
    let due = Due {
        drive_id: drive_id.to_string(),
        root,
        file_id: file_id.to_string(),
        rel_path,
        created_by: created_by.to_string(),
        schedule: settings.schedule,
        due_at: crate::db::now_unix(),
    };
    Scheduler::new(
        state.db.clone(),
        state.data_dir.clone(),
        state.job_manager.clone(),
    )
    .start(due)
}

impl Scheduler {
    fn new(db: Arc<crate::Db>, data_dir: PathBuf, jobs: Arc<JobManager>) -> Self {
        let runner_data_dir = data_dir.clone();
        let runner: RunFn = Arc::new(move |path, drive_id, rel_path, cancel| {
            let context =
                SyncContext::new(runner_data_dir.clone(), drive_id, rel_path, cancel.clone());
            sync::sync_file(&context, path)
        });
        Self {
            db,
            data_dir,
            jobs,
            shared: shared().clone(),
            runner,
            rebuilt: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    /// One look for work: rebuild any newly seen drive's registry, then start
    /// the earliest due backup if nothing is running.
    fn tick(&self) {
        let drives = usable_drives(&self.db);
        self.rebuild_new(&drives);
        if self.shared.is_running() {
            return;
        }
        let now = crate::db::now_unix();
        let mut due = Vec::new();
        for drive in &drives {
            let Ok(conn) = crate::drives::drive_db::open(Path::new(&drive.mount_point)) else {
                continue;
            };
            let entries = match registry::list(&conn) {
                Ok(entries) => entries,
                Err(err) => {
                    warn!(drive = %drive.label, error = %err, "could not read the email backup registry");
                    continue;
                }
            };
            for entry in entries {
                if let Some(candidate) = self.inspect(drive, &entry, now) {
                    due.push(candidate);
                }
            }
        }
        // The oldest due first, then the path, so a tie is stable across
        // ticks and the same backup does not jump the queue randomly.
        due.retain(|candidate| candidate.due_at <= now);
        due.sort_by(|a, b| {
            a.due_at
                .cmp(&b.due_at)
                .then_with(|| a.rel_path.cmp(&b.rel_path))
        });
        if let Some(next) = due.into_iter().next()
            && let Err(err) = self.start(next)
        {
            debug!(error = %err, "could not start an email backup sync");
        }
    }

    /// A registry row as a possible run, and what `/status` should say about
    /// its next run meanwhile.
    fn inspect(&self, drive: &crate::db::DriveRow, entry: &Entry, now: i64) -> Option<Due> {
        let root = PathBuf::from(&drive.mount_point);
        let Some(rel_path) = registry::clean_rel(&entry.rel_path) else {
            self.shared
                .set_plan(&run_key(&drive.id, &entry.rel_path), None);
            return None;
        };
        let path = backup_path(&root, &rel_path);
        if !path.is_file() {
            self.shared.set_plan(&run_key(&drive.id, &rel_path), None);
            return None;
        }
        let store = match Store::open_readonly(&path) {
            Ok(store) => store,
            Err(err) => {
                debug!(
                    path = %entry.rel_path,
                    error = %err,
                    "could not read an email backup this tick"
                );
                self.shared.set_plan(&run_key(&drive.id, &rel_path), None);
                return None;
            }
        };
        let settings = match store.settings() {
            Ok(settings) => settings,
            Err(err) => {
                debug!(path = %entry.rel_path, error = %err, "could not read an email backup's settings");
                self.shared.set_plan(&run_key(&drive.id, &rel_path), None);
                return None;
            }
        };
        match store.state() {
            Ok("ready") => {}
            Ok(state) => {
                debug!(path = %entry.rel_path, state, "email backup is not ready to sync");
                self.shared.set_plan(&run_key(&drive.id, &rel_path), None);
                return None;
            }
            Err(err) => {
                debug!(path = %entry.rel_path, error = %err, "could not read an email backup's state");
                self.shared.set_plan(&run_key(&drive.id, &rel_path), None);
                return None;
            }
        }
        let Some(seconds) = interval(&settings.schedule) else {
            self.shared.set_plan(&run_key(&drive.id, &rel_path), None);
            return None;
        };
        let last_sync_at = store.last_sync_at().unwrap_or(None);
        let due_at =
            self.shared
                .planned(&run_key(&drive.id, &rel_path), last_sync_at, seconds, now);
        Some(Due {
            drive_id: drive.id.clone(),
            root,
            file_id: entry.file_id.clone(),
            rel_path,
            created_by: entry.created_by.clone(),
            schedule: settings.schedule,
            due_at,
        })
    }

    /// Start one due backup, holding the one-sync slot and recording a
    /// [`crate::jobs::MAILBAK_SYNC`] job for the jobs list.
    fn start(&self, due: Due) -> Result<(), MailbakError> {
        let key = run_key(&due.drive_id, &due.rel_path);
        if !self.shared.try_begin(&key) {
            return Err(MailbakError::Busy);
        }
        let drive_id = due.drive_id.clone();
        let rel_path = due.rel_path.clone();
        let file_id = due.file_id.clone();
        let created_by = due.created_by.clone();
        let scheduler = self.clone();
        let outcome = self.jobs.spawn_mailbak_sync(
            &drive_id,
            &rel_path,
            &file_id,
            &created_by,
            move |cancel| {
                let _slot = SlotGuard {
                    shared: scheduler.shared.clone(),
                    key: run_key(&due.drive_id, &due.rel_path),
                };
                let runner = scheduler.runner.clone();
                // A panic must still record a result. Otherwise the file's
                // last sync never moves and the next tick retries every
                // minute instead of waiting for the normal retry window.
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    (*runner)(&due.path(), &due.drive_id, &due.rel_path, &cancel)
                }))
                .unwrap_or_else(|_| {
                    warn!(drive = %due.drive_id, "email backup sync panicked");
                    Err(MailbakError::Internal(
                        "the email backup sync stopped unexpectedly".into(),
                    ))
                });
                scheduler.finish(&due, &result)
            },
        );
        match outcome {
            Ok(_) => Ok(()),
            Err(JobError::Busy) => {
                self.shared.end(&key);
                Err(MailbakError::Busy)
            }
            Err(err) => {
                self.shared.end(&file_id);
                Err(MailbakError::Internal(err.to_string()))
            }
        }
    }

    /// Record how a run ended: the drive registry for the settings card, the
    /// next due time for `/status`, and the text the jobs list shows.
    fn finish(&self, due: &Due, outcome: &Result<SyncResult, MailbakError>) -> Option<String> {
        let now = crate::db::now_unix();
        let (result, error) = match outcome {
            Ok(result) if result.paused => ("paused", None),
            Ok(_) => ("ok", None),
            Err(MailbakError::Cancelled) => ("paused", None),
            Err(MailbakError::NeedsReconnect) => {
                ("reconnect", Some(MailbakError::NeedsReconnect.message()))
            }
            Err(err) => ("error", Some(err.message())),
        };
        match outcome {
            Ok(result) => info!(
                drive = %due.drive_id,
                folders = result.folders,
                fetched = result.fetched,
                left = result.left,
                "email backup sync finished"
            ),
            Err(err) => warn!(
                drive = %due.drive_id,
                code = err.code(),
                "email backup sync failed"
            ),
        }
        if let Ok(conn) = crate::drives::drive_db::open(&due.root) {
            match registry::record_result(&conn, &due.rel_path, result, error.as_deref()) {
                Ok(()) => crate::drives::ram_cache::note_drive_write(&due.drive_id),
                Err(err) => warn!(error = %err, "could not record an email backup's last sync"),
            }
        }
        let key = run_key(&due.drive_id, &due.rel_path);
        match result {
            // A run that needs the person waits for them: the file's state
            // stays `reconnect` until a credential clears the problem.
            "paused" | "reconnect" => self.shared.set_plan(&key, None),
            "ok" => self.shared.set_plan(
                &key,
                interval(&due.schedule).map(|seconds| Plan {
                    at: now.saturating_add(seconds),
                    retry: false,
                }),
            ),
            _ => self.shared.set_plan(
                &key,
                Some(Plan {
                    at: now.saturating_add(RETRY.as_secs() as i64),
                    retry: true,
                }),
            ),
        }
        error
    }

    /// Rebuild the registry of a drive this process has not seen yet, so a
    /// lost microdb (or a backup deleted through WebDAV) settles once without
    /// opening every drive on every tick.
    fn rebuild_new(&self, drives: &[crate::db::DriveRow]) {
        if drives.is_empty() {
            return;
        }
        let created_by = self
            .db
            .lock()
            .ok()
            .and_then(|conn| crate::db::first_admin(&conn).ok().flatten())
            .map_or_else(String::new, |user| user.id);
        for drive in drives {
            if !lock(&self.rebuilt).insert(drive.id.clone()) {
                continue;
            }
            let found = registry::rebuild_from_scan(
                Path::new(&drive.mount_point),
                &drive.id,
                &self.data_dir,
                &created_by,
            );
            if found > 0 {
                info!(
                    drive = %drive.label,
                    found,
                    "registered the email backups found on a drive"
                );
            }
        }
    }
}

/// The drives whose files this Luna can read right now, in the order the
/// drive list gives them.
fn usable_drives(db: &crate::Db) -> Vec<crate::db::DriveRow> {
    /// A sync writes as it fetches. Starting one on a drive with almost no
    /// room only logs in and then fails on the first commit.
    const MIN_FREE_BYTES: u64 = 64 * 1024 * 1024;
    let Ok(conn) = db.lock() else {
        return Vec::new();
    };
    crate::db::list_drives(&conn)
        .unwrap_or_default()
        .into_iter()
        .filter(|drive| {
            !drive.mount_point.is_empty()
                && drive.state == "as_is"
                && crate::drives::summary::disk_space(Path::new(&drive.mount_point))
                    .is_none_or(|space| space.free_bytes > MIN_FREE_BYTES)
        })
        .collect()
}

/// Poison-safe locks: a panic in one run must not stop every later sync.
fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::mailbak::store::Settings;
    use crate::testutil::{mount_drive, wait_until};

    struct Env {
        dir: tempfile::TempDir,
        db: Arc<crate::Db>,
        root: PathBuf,
        jobs: Arc<JobManager>,
    }

    fn env() -> Env {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let root = mount_drive(&conn, dir.path(), "d1");
        let db = Arc::new(crate::Db::new(conn));
        let jobs = Arc::new(JobManager::new(
            db.clone(),
            crate::photos::photos_indexer::PhotosIndexer::start(),
        ));
        Env {
            dir,
            db,
            root,
            jobs,
        }
    }

    /// A backup file that is set up and ready, with `schedule`.
    fn backup(root: &Path, rel_path: &str, file_id: &str, schedule: &str) -> PathBuf {
        let path = root.join(rel_path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut store = Store::open(&path).unwrap();
        store
            .set_meta_many(&[
                ("file_id", file_id.to_string()),
                ("address", "maria@chenfamily.example".to_string()),
                ("provider", "fastmail".to_string()),
                ("host", "imap.fastmail.com".to_string()),
                ("port", "993".to_string()),
                ("username", "maria@chenfamily.example".to_string()),
            ])
            .unwrap();
        store
            .save_settings(&Settings {
                folders: vec!["Inbox".to_string()],
                schedule: schedule.to_string(),
                ..Settings::default()
            })
            .unwrap();
        path
    }

    fn register(root: &Path, rel_path: &str, file_id: &str) {
        let conn = crate::drives::drive_db::open(root).unwrap();
        registry::register(&conn, file_id, rel_path, "u1").unwrap();
    }

    fn scheduler(env: &Env) -> (Scheduler, Shared, Arc<AtomicUsize>) {
        let runs = Arc::new(AtomicUsize::new(0));
        let counter = runs.clone();
        let runner: RunFn = Arc::new(
            move |_path, _drive_id, _rel_path, _cancel| -> Result<SyncResult, MailbakError> {
                counter.fetch_add(1, Ordering::SeqCst);
                Ok(SyncResult::default())
            },
        );
        let shared = Shared::default();
        let scheduler = Scheduler {
            db: env.db.clone(),
            data_dir: env.dir.path().to_path_buf(),
            jobs: env.jobs.clone(),
            shared: shared.clone(),
            runner,
            rebuilt: Arc::new(Mutex::new(HashSet::new())),
        };
        (scheduler, shared, runs)
    }

    fn last_result(root: &Path, rel_path: &str) -> Option<String> {
        let conn = crate::drives::drive_db::open(root).unwrap();
        registry::get(&conn, rel_path).unwrap().unwrap().last_result
    }

    /// The sync worker has finished, row update included, so the next tick may
    /// start. This is what a minute between ticks gives the daemon for free.
    fn sync_finished(db: &Arc<crate::Db>) -> bool {
        let Ok(conn) = db.lock() else {
            return false;
        };
        crate::db::list_jobs(&conn, 10)
            .unwrap()
            .iter()
            .all(|job| job.kind != crate::jobs::MAILBAK_SYNC || job.state != "running")
    }

    #[test]
    fn a_read_only_drive_is_not_scheduled() {
        let env = env();
        assert_eq!(usable_drives(&env.db).len(), 1);
        env.db
            .lock()
            .unwrap()
            .execute("UPDATE drives SET state = 'readonly' WHERE id = 'd1'", [])
            .unwrap();
        assert!(usable_drives(&env.db).is_empty());
    }

    #[test]
    fn schedules_map_to_intervals_and_manual_never_runs() {
        assert_eq!(interval("15m"), Some(900));
        assert_eq!(interval("1h"), Some(3_600));
        assert_eq!(interval("6h"), Some(21_600));
        assert_eq!(interval("1d"), Some(86_400));
        assert_eq!(interval("manual"), None);
        assert_eq!(interval("sometimes"), None);

        let now = 1_000_000;
        assert_eq!(next_run_after(None, "1h", now), Some(now));
        assert_eq!(next_run_after(Some(now - 10), "1h", now), Some(now + 3_590));
        assert_eq!(next_run_after(Some(now), "manual", now), None);
    }

    #[tokio::test]
    async fn a_due_backup_syncs_once_and_is_recorded() {
        let env = env();
        backup(&env.root, "Mail/Fastmail.lunamailbak", "id-a", "1h");
        register(&env.root, "Mail/Fastmail.lunamailbak", "id-a");
        let (scheduler, shared, runs) = scheduler(&env);

        scheduler.tick();
        assert!(wait_until(Duration::from_secs(5), || {
            runs.load(Ordering::SeqCst) == 1
        }));
        assert!(wait_until(Duration::from_secs(5), || !shared.is_running()));
        assert!(wait_until(Duration::from_secs(5), || {
            let conn = env.db.lock().unwrap();
            crate::db::list_jobs(&conn, 10)
                .unwrap()
                .iter()
                .any(|job| job.kind == crate::jobs::MAILBAK_SYNC && job.state == "done")
        }));

        assert_eq!(
            last_result(&env.root, "Mail/Fastmail.lunamailbak").as_deref(),
            Some("ok")
        );
        let next = shared
            .next_for(&run_key("d1", "Mail/Fastmail.lunamailbak"))
            .expect("a next run");
        assert!(next > crate::db::now_unix());
    }

    #[tokio::test]
    async fn a_manual_schedule_and_a_paused_backup_never_start() {
        let env = env();
        backup(&env.root, "Mail/Manual.lunamailbak", "id-manual", "manual");
        register(&env.root, "Mail/Manual.lunamailbak", "id-manual");
        let path = backup(&env.root, "Mail/Paused.lunamailbak", "id-paused", "1h");
        {
            let mut store = Store::open(&path).unwrap();
            let mut settings = store.settings().unwrap();
            settings.paused = true;
            store.save_settings(&settings).unwrap();
        }
        register(&env.root, "Mail/Paused.lunamailbak", "id-paused");
        let (scheduler, shared, runs) = scheduler(&env);

        scheduler.tick();
        std::thread::sleep(Duration::from_millis(150));
        assert_eq!(runs.load(Ordering::SeqCst), 0);
        assert!(
            shared
                .next_for(&run_key("d1", "Mail/Manual.lunamailbak"))
                .is_none()
        );
        assert!(
            shared
                .next_for(&run_key("d1", "Mail/Paused.lunamailbak"))
                .is_none()
        );
    }

    #[tokio::test]
    async fn only_one_backup_syncs_at_a_time() {
        let env = env();
        backup(&env.root, "Mail/Fastmail.lunamailbak", "id-a", "1h");
        register(&env.root, "Mail/Fastmail.lunamailbak", "id-a");
        let (scheduler, shared, runs) = scheduler(&env);

        assert!(shared.try_begin("another-backup"));
        scheduler.tick();
        std::thread::sleep(Duration::from_millis(150));
        assert_eq!(runs.load(Ordering::SeqCst), 0, "a second sync started");

        shared.end("another-backup");
        scheduler.tick();
        assert!(wait_until(Duration::from_secs(5), || {
            runs.load(Ordering::SeqCst) == 1
        }));
        assert!(wait_until(Duration::from_secs(5), || {
            !shared.is_running() && sync_finished(&env.db)
        }));
    }

    #[tokio::test]
    async fn a_refused_sign_in_waits_for_the_person_and_then_runs() {
        let env = env();
        let path = backup(&env.root, "Mail/Fastmail.lunamailbak", "id-a", "1h");
        register(&env.root, "Mail/Fastmail.lunamailbak", "id-a");
        let runs = Arc::new(AtomicUsize::new(0));
        let counter = runs.clone();
        let runner: RunFn = Arc::new(
            move |path, _drive_id, _rel_path, _cancel| -> Result<SyncResult, MailbakError> {
                counter.fetch_add(1, Ordering::SeqCst);
                // What `sync_file` does when the credential is refused: the file
                // itself records why the scheduler must wait for the person.
                if let Ok(mut store) = Store::open(path) {
                    let _ = store
                        .set_problem("needs_reconnect", &MailbakError::NeedsReconnect.message());
                }
                Err(MailbakError::NeedsReconnect)
            },
        );
        let shared = Shared::default();
        let scheduler = Scheduler {
            db: env.db.clone(),
            data_dir: env.dir.path().to_path_buf(),
            jobs: env.jobs.clone(),
            shared: shared.clone(),
            runner,
            rebuilt: Arc::new(Mutex::new(HashSet::new())),
        };

        scheduler.tick();
        assert!(wait_until(Duration::from_secs(5), || !shared.is_running()));
        assert_eq!(
            last_result(&env.root, "Mail/Fastmail.lunamailbak").as_deref(),
            Some("reconnect")
        );
        assert!(
            shared
                .next_for(&run_key("d1", "Mail/Fastmail.lunamailbak"))
                .is_none(),
            "a reconnect has no retry"
        );
        assert!(wait_until(Duration::from_secs(5), || sync_finished(
            &env.db
        )));
        scheduler.tick();
        std::thread::sleep(Duration::from_millis(150));
        assert_eq!(runs.load(Ordering::SeqCst), 1, "a reconnect retried");

        // The person signs in again: the file no longer asks for them, and
        // the next tick picks the backup up without a restart.
        let mut store = Store::open(&path).unwrap();
        store.clear_problem().unwrap();
        scheduler.tick();
        assert!(wait_until(Duration::from_secs(5), || {
            runs.load(Ordering::SeqCst) == 2
        }));
        assert!(wait_until(Duration::from_secs(5), || {
            !shared.is_running() && sync_finished(&env.db)
        }));
    }

    #[tokio::test]
    async fn a_failed_run_waits_before_trying_again() {
        let env = env();
        backup(&env.root, "Mail/Fastmail.lunamailbak", "id-a", "1h");
        register(&env.root, "Mail/Fastmail.lunamailbak", "id-a");
        let runs = Arc::new(AtomicUsize::new(0));
        let counter = runs.clone();
        let runner: RunFn = Arc::new(
            move |_path, _drive_id, _rel_path, _cancel| -> Result<SyncResult, MailbakError> {
                counter.fetch_add(1, Ordering::SeqCst);
                Err(MailbakError::CannotReachServer {
                    host: "imap.fastmail.com".to_string(),
                })
            },
        );
        let shared = Shared::default();
        let scheduler = Scheduler {
            db: env.db.clone(),
            data_dir: env.dir.path().to_path_buf(),
            jobs: env.jobs.clone(),
            shared: shared.clone(),
            runner,
            rebuilt: Arc::new(Mutex::new(HashSet::new())),
        };

        scheduler.tick();
        assert!(wait_until(Duration::from_secs(5), || !shared.is_running()));
        assert!(wait_until(Duration::from_secs(5), || sync_finished(
            &env.db
        )));
        assert_eq!(
            last_result(&env.root, "Mail/Fastmail.lunamailbak").as_deref(),
            Some("error")
        );
        let plan = shared
            .plan(&run_key("d1", "Mail/Fastmail.lunamailbak"))
            .expect("a retry");
        assert!(plan.retry);
        let now = crate::db::now_unix();
        assert!(plan.at >= now + RETRY.as_secs() as i64 - 5);

        scheduler.tick();
        std::thread::sleep(Duration::from_millis(150));
        assert_eq!(runs.load(Ordering::SeqCst), 1, "a fresh failure retried");
    }

    #[tokio::test]
    async fn a_new_drive_registers_the_backups_its_microdb_lost() {
        let env = env();
        backup(&env.root, "Mail/Fastmail.lunamailbak", "id-a", "1h");
        // No registry row: only the file itself knows its id.
        let (scheduler, _shared, runs) = scheduler(&env);

        scheduler.tick();
        assert!(wait_until(Duration::from_secs(5), || {
            runs.load(Ordering::SeqCst) == 1
        }));
        assert!(wait_until(Duration::from_secs(5), || sync_finished(
            &env.db
        )));
        let conn = crate::drives::drive_db::open(&env.root).unwrap();
        assert!(
            registry::get(&conn, "Mail/Fastmail.lunamailbak")
                .unwrap()
                .is_some()
        );
    }
}

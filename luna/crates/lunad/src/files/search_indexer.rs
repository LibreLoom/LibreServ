//! The drive catalog: one discovery and recovery coordinator per Luna.
//!
//! It owns each mounted drive's filesystem watch, walks the tree once per
//! refresh, records what changed in the name index, and fans those changes
//! out to the derived indexes. Name search is the catalog's own derived FTS
//! table; photos and file contents stay separate tables and workers with
//! their own costs and failure modes.
//!
//! Ordinary refreshes trust folder mtimes, like name search always has. An
//! explicit Rescan reads every folder on one drive while still comparing
//! file metadata, so an unchanged drive queues no thumbnail, OCR or vector
//! work. Failed scans retry with capped backoff while the drive is mounted;
//! an incomplete or interrupted walk never tells a derived index to prune.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, Weak};
use std::thread;
use std::time::{Duration, Instant};

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};

use crate::files::content::indexer::{ContentIndexer, ContentStatus};
use crate::files::index::{self, IndexDelta};
use crate::photos::photos_indexer::PhotosIndexer;

/// A written-to folder is re-read this long after its last write, so a burst
/// of uploads costs one read instead of one each.
const DIRTY_DEBOUNCE: Duration = Duration::from_millis(1200);
/// How often a running scan re-checks its mount and drive marker.
const MOUNT_CHECK_EVERY: u64 = 16;
const IDENTITY_CHECK_EVERY: u64 = 128;
/// First automatic retry after a failed drive scan, doubled per attempt.
const SCAN_RETRY_BASE: Duration = Duration::from_secs(30);
const SCAN_RETRY_MAX: Duration = Duration::from_secs(30 * 60);

enum Job {
    Scan { drive_id: String, force: bool },
    Dirty { drive_id: String, rel: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DriveScan {
    Queued,
    Scanning,
    Ready,
    Failed,
}

#[derive(Debug, Clone)]
struct Progress {
    state: DriveScan,
    /// Folders visited by the current (or last) pass.
    dirs: u64,
    failures: u32,
    retry_at: Option<Instant>,
}

/// What `GET /api/v1/search` reports about indexing.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ScanStatus {
    /// Any drive is still being read.
    pub scanning: bool,
    pub drives_total: usize,
    pub drives_done: usize,
    /// Drives that couldn't be read, so their files may be missing.
    pub drives_failed: usize,
    /// Ids of the drives in `DriveScan::Failed`. The API resolves labels for
    /// drives the caller may see.
    pub failed_drives: Vec<String>,
    /// Folders read so far across all drives.
    pub dirs_indexed: u64,
}

#[derive(Debug, Clone)]
pub struct CatalogError {
    pub drive_id: String,
    /// Keeps `{drive}` so the API can fill in only a label the caller may see.
    pub message: String,
}

/// A clear, actionable indexing failure for one drive. API handlers resolve
/// the drive's label for the caller before the UI shows it in a status chip.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexIssue {
    pub kind: IndexIssueKind,
    pub drive_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IndexIssueKind {
    /// The drive's catalog scan failed or was incomplete.
    DriveRead,
    /// Reading the drive's photos for the gallery failed.
    PhotosUpdate,
}

struct MountEntry {
    root: PathBuf,
    epoch: u64,
}

struct MountWatch {
    _watcher: RecommendedWatcher,
}

struct Shared {
    mounts: Mutex<HashMap<String, MountEntry>>,
    watches: Mutex<HashMap<String, MountWatch>>,
    progress: Mutex<HashMap<String, Progress>>,
    active: Mutex<Option<String>>,
    last_error: Mutex<Option<CatalogError>>,
    photos: Mutex<Option<Weak<PhotosIndexer>>>,
    next_epoch: AtomicU64,
}

impl Shared {
    fn new() -> Self {
        Self {
            mounts: Mutex::new(HashMap::new()),
            watches: Mutex::new(HashMap::new()),
            progress: Mutex::new(HashMap::new()),
            active: Mutex::new(None),
            last_error: Mutex::new(None),
            photos: Mutex::new(None),
            next_epoch: AtomicU64::new(1),
        }
    }

    fn current_mount(&self, drive_id: &str) -> Option<(PathBuf, u64)> {
        self.mounts
            .lock()
            .unwrap()
            .get(drive_id)
            .map(|m| (m.root.clone(), m.epoch))
    }

    fn photos(&self) -> Option<Arc<PhotosIndexer>> {
        self.photos.lock().unwrap().as_ref().and_then(Weak::upgrade)
    }
}

pub struct SearchIndexer {
    tx: Sender<Job>,
    shared: Arc<Shared>,
    /// Reads files' words once their names are indexed.
    content: Arc<ContentIndexer>,
}

static NUDGE: Mutex<Option<Sender<Job>>> = Mutex::new(None);

/// Tell the catalog a folder changed so its refresh lands within a moment.
/// Called wherever Luna drops a folder's indexed state; a no-op when no
/// catalog is running.
pub fn nudge_dir(drive_id: &str, rel: &str) {
    if let Some(tx) = NUDGE.lock().unwrap().as_ref() {
        let _ = tx.send(Job::Dirty {
            drive_id: drive_id.to_string(),
            rel: rel.to_string(),
        });
    }
}

/// Ask the catalog to catch up a whole drive. Folders whose timestamp hasn't
/// moved cost one stat each.
pub fn nudge_drive(drive_id: &str) {
    if let Some(tx) = NUDGE.lock().unwrap().as_ref() {
        let _ = tx.send(Job::Scan {
            drive_id: drive_id.to_string(),
            force: false,
        });
    }
}

impl SearchIndexer {
    pub fn start() -> Arc<Self> {
        let (tx, rx) = mpsc::channel::<Job>();
        let shared = Arc::new(Shared::new());
        let content = ContentIndexer::start();
        let worker_shared = shared.clone();
        let worker_content = content.clone();
        thread::Builder::new()
            .name("luna-drive-catalog".into())
            .spawn(move || worker(rx, worker_shared, worker_content))
            .expect("spawn drive catalog");
        // The newest catalog receives nudges; an older one (tests) then ends
        // once its owner drops it.
        *NUDGE.lock().unwrap() = Some(tx.clone());
        Arc::new(Self {
            tx,
            shared,
            content,
        })
    }

    /// Connect the photo-derived worker to catalog change events. Uses a weak
    /// reference so the catalog owns no worker and shutdown cannot cycle.
    pub fn attach_photos(&self, photos: Weak<PhotosIndexer>) {
        *self.shared.photos.lock().unwrap() = Some(photos);
    }

    /// Give the content worker the house database for people scanning.
    pub fn set_house_db(&self, db: Arc<crate::Db>) {
        self.content.set_house_db(db);
    }

    /// Start (or refresh) reading a mounted drive. A working watcher on the
    /// same mount stays in place; only a changed path or missing watch arms a
    /// new one. Folders that haven't changed cost one stat each.
    pub fn watch_mount(&self, drive_id: &str, mount: PathBuf) {
        self.content.watch_mount(drive_id, mount.clone());
        let same_mount = {
            let mut mounts = self.shared.mounts.lock().unwrap();
            match mounts.get(drive_id) {
                Some(existing) if existing.root == mount => true,
                _ => {
                    let epoch = self.shared.next_epoch.fetch_add(1, Ordering::Relaxed);
                    mounts.insert(
                        drive_id.to_string(),
                        MountEntry {
                            root: mount.clone(),
                            epoch,
                        },
                    );
                    false
                }
            }
        };
        let has_watch = self.shared.watches.lock().unwrap().contains_key(drive_id);
        let armed_new = !same_mount || !has_watch;
        if armed_new {
            self.start_watcher(drive_id, &mount);
        }
        let has_progress = self.shared.progress.lock().unwrap().contains_key(drive_id);
        if armed_new || !has_progress {
            self.enqueue_scan(drive_id, false);
        }
    }

    /// Forget a drive that was ejected or unplugged. Its progress goes away
    /// and any running scan stops at the next folder boundary. A failed scan's
    /// error goes with it: there is nothing to retry until the drive returns.
    pub fn unwatch_mount(&self, drive_id: &str) {
        self.content.unwatch_mount(drive_id);
        self.shared.mounts.lock().unwrap().remove(drive_id);
        self.shared.watches.lock().unwrap().remove(drive_id);
        self.shared.progress.lock().unwrap().remove(drive_id);
        clear_error(&self.shared, drive_id);
    }

    /// How far reading files' words has got.
    pub fn content_status(&self) -> ContentStatus {
        self.content.status()
    }

    /// Re-read these drives. `force` re-reads every folder instead of
    /// trusting folder timestamps.
    pub fn rescan(&self, drives: Vec<(String, PathBuf)>, force: bool) {
        for (id, mount) in drives {
            if self
                .shared
                .mounts
                .lock()
                .unwrap()
                .get(&id)
                .is_some_and(|entry| entry.root == mount)
            {
                self.enqueue_scan(&id, force);
            } else {
                self.watch_mount(&id, mount);
                if force {
                    self.enqueue_scan(&id, true);
                }
            }
        }
    }

    /// Incremental refresh for internal callers: watcher changes, remounts,
    /// moves, sharing changes.
    pub fn refresh(&self, drive_id: &str) -> bool {
        self.enqueue_scan(drive_id, false)
    }

    /// Forced single-drive discovery walk: ignore cached folder mtimes and
    /// compare every file, then queue only actual deltas.
    pub fn force_rescan(&self, drive_id: &str) -> bool {
        self.enqueue_scan(drive_id, true)
    }

    pub fn is_watching(&self, drive_id: &str) -> bool {
        self.shared.watches.lock().unwrap().contains_key(drive_id)
    }

    /// Current mount path registered for indexing, if any.
    pub fn watched_mount(&self, drive_id: &str) -> Option<PathBuf> {
        self.shared
            .mounts
            .lock()
            .unwrap()
            .get(drive_id)
            .map(|m| m.root.clone())
    }

    /// Drive ids currently registered with the catalog.
    pub fn watched_drives(&self) -> Vec<String> {
        self.shared.mounts.lock().unwrap().keys().cloned().collect()
    }

    /// Current mount path if this drive is still the one being watched.
    pub(crate) fn mounted(&self, drive_id: &str) -> Option<PathBuf> {
        self.watched_mount(drive_id)
    }

    pub fn mark_dirty(&self, drive_id: &str, rel: &str) {
        let _ = self.tx.send(Job::Dirty {
            drive_id: drive_id.to_string(),
            rel: rel.to_string(),
        });
    }

    pub fn status(&self) -> ScanStatus {
        let progress = self.shared.progress.lock().unwrap();
        let failed_drives: Vec<String> = progress
            .iter()
            .filter(|(_, p)| p.state == DriveScan::Failed)
            .map(|(id, _)| id.clone())
            .collect();
        ScanStatus {
            scanning: progress
                .values()
                .any(|p| matches!(p.state, DriveScan::Queued | DriveScan::Scanning)),
            drives_total: progress.len(),
            drives_done: progress
                .values()
                .filter(|p| p.state == DriveScan::Ready)
                .count(),
            drives_failed: failed_drives.len(),
            failed_drives,
            dirs_indexed: progress.values().map(|p| p.dirs).sum(),
        }
    }

    pub(crate) fn scanning_drive(&self) -> Option<String> {
        self.shared.active.lock().unwrap().clone()
    }

    pub(crate) fn scan_error(&self) -> Option<CatalogError> {
        self.shared.last_error.lock().unwrap().clone()
    }

    fn enqueue_scan(&self, drive_id: &str, force: bool) -> bool {
        if !self.shared.mounts.lock().unwrap().contains_key(drive_id) {
            return false;
        }
        {
            let mut progress = self.shared.progress.lock().unwrap();
            let p = progress.entry(drive_id.to_string()).or_insert(Progress {
                state: DriveScan::Queued,
                dirs: 0,
                failures: 0,
                retry_at: None,
            });
            p.state = DriveScan::Queued;
            p.retry_at = None;
        }
        self.tx
            .send(Job::Scan {
                drive_id: drive_id.to_string(),
                force,
            })
            .is_ok()
    }

    fn start_watcher(&self, drive_id: &str, mount: &Path) {
        // Drop the previous watcher before arming a replacement.
        self.shared.watches.lock().unwrap().remove(drive_id);
        let drive_id_owned = drive_id.to_string();
        let root = mount.to_path_buf();
        let tx = self.tx.clone();
        let watcher = RecommendedWatcher::new(
            move |res: notify::Result<notify::Event>| match res {
                Ok(event) => handle_watch_event(&tx, &drive_id_owned, &root, event),
                Err(_) => {
                    let _ = tx.send(Job::Scan {
                        drive_id: drive_id_owned.clone(),
                        force: false,
                    });
                }
            },
            notify::Config::default(),
        );
        let Ok(mut watcher) = watcher else {
            tracing::warn!(drive_id, "drive watcher unavailable; rescans will catch up");
            return;
        };
        if let Err(e) = watcher.watch(mount, RecursiveMode::Recursive) {
            tracing::warn!(drive_id, error = %e, "could not watch drive for changes");
            return;
        }
        let mut guard = self.shared.watches.lock().unwrap();
        guard.insert(drive_id.to_string(), MountWatch { _watcher: watcher });
    }
}

fn worker(rx: mpsc::Receiver<Job>, shared: Arc<Shared>, content: Arc<ContentIndexer>) {
    // (drive, force), oldest first; a drive appears once.
    let mut scans: VecDeque<(String, bool)> = VecDeque::new();
    let mut dirty: HashMap<(String, String), Instant> = HashMap::new();
    loop {
        due_retries(&shared, &mut scans);
        // Sleep until a job arrives, a dirty folder is due, or a retry is due.
        let wait = next_wait_for_worker(&scans, &dirty, &shared);
        let got = match wait {
            None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
            Some(wait) => rx.recv_timeout(wait.max(Duration::from_millis(50))),
        };
        match got {
            Ok(job) => queue_job(job, &mut scans, &mut dirty),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
        }
        while let Ok(job) = rx.try_recv() {
            queue_job(job, &mut scans, &mut dirty);
        }
        due_retries(&shared, &mut scans);

        if let Some((drive_id, force)) = scans.pop_front() {
            // The whole-drive pass covers any pending folder reads queued
            // before it started.
            dirty.retain(|(id, _), _| id != &drive_id);
            run_scan(&shared, &content, &drive_id, force);
            if scans.is_empty() {
                *shared.active.lock().unwrap() = None;
            }
            continue;
        }

        let due: Vec<(String, String)> = dirty
            .iter()
            .filter(|(_, at)| at.elapsed() >= DIRTY_DEBOUNCE)
            .map(|(key, _)| key.clone())
            .collect();
        for key in due {
            dirty.remove(&key);
            run_dirty_refresh(&shared, &content, &key.0, &key.1);
        }
    }
}

/// How long the worker may block for the next job: `None` (until one comes)
/// when nothing is queued, zero while scans wait, else until the earliest
/// dirty folder's debounce or retry ends.
#[cfg(test)]
fn next_wait(
    scans: &VecDeque<(String, bool)>,
    dirty: &HashMap<(String, String), Instant>,
) -> Option<Duration> {
    if !scans.is_empty() {
        return Some(Duration::ZERO);
    }
    dirty
        .values()
        .map(|at| DIRTY_DEBOUNCE.saturating_sub(at.elapsed()))
        .min()
}

fn next_wait_for_worker(
    scans: &VecDeque<(String, bool)>,
    dirty: &HashMap<(String, String), Instant>,
    shared: &Shared,
) -> Option<Duration> {
    if !scans.is_empty() {
        return Some(Duration::ZERO);
    }
    let dirty_wait = dirty
        .values()
        .map(|at| DIRTY_DEBOUNCE.saturating_sub(at.elapsed()))
        .min();
    let retry_wait = shared
        .progress
        .lock()
        .unwrap()
        .values()
        .filter_map(|p| p.retry_at)
        .map(|at| at.saturating_duration_since(Instant::now()))
        .min();
    match (dirty_wait, retry_wait) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) | (None, Some(a)) => Some(a),
        (None, None) => None,
    }
}

fn due_retries(shared: &Shared, scans: &mut VecDeque<(String, bool)>) {
    let now = Instant::now();
    let mounts: Vec<String> = shared.mounts.lock().unwrap().keys().cloned().collect();
    let due: Vec<String> = shared
        .progress
        .lock()
        .unwrap()
        .iter()
        .filter(|(id, p)| {
            p.state == DriveScan::Failed
                && p.retry_at.is_some_and(|at| at <= now)
                && mounts.iter().any(|m| m == *id)
                && !scans.iter().any(|(queued, _)| queued == *id)
        })
        .map(|(id, _)| id.clone())
        .collect();
    for id in due {
        if let Some(p) = shared.progress.lock().unwrap().get_mut(&id) {
            p.state = DriveScan::Queued;
            p.retry_at = None;
        }
        scans.push_back((id, false));
    }
}

fn queue_job(
    job: Job,
    scans: &mut VecDeque<(String, bool)>,
    dirty: &mut HashMap<(String, String), Instant>,
) {
    match job {
        Job::Scan { drive_id, force } => match scans.iter_mut().find(|(id, _)| *id == drive_id) {
            Some((_, queued_force)) => *queued_force |= force,
            None => scans.push_back((drive_id, force)),
        },
        Job::Dirty { drive_id, rel } => {
            dirty.insert((drive_id, rel), Instant::now());
        }
    }
}

fn set_progress(shared: &Shared, drive_id: &str, state: DriveScan, dirs: Option<u64>) {
    let mut progress = shared.progress.lock().unwrap();
    if let Some(p) = progress.get_mut(drive_id) {
        p.state = state;
        if let Some(dirs) = dirs {
            p.dirs = dirs;
        }
    }
}

fn mount_current(shared: &Shared, drive_id: &str, root: &Path, epoch: u64) -> bool {
    shared
        .mounts
        .lock()
        .unwrap()
        .get(drive_id)
        .is_some_and(|m| m.root == root && m.epoch == epoch)
}

fn scan_retry_delay(drive_id: &str, failures: u32) -> Duration {
    let exp = failures.min(10);
    let base = SCAN_RETRY_BASE
        .saturating_mul(1u32 << exp)
        .min(SCAN_RETRY_MAX);
    let mut hash = 0u64;
    for byte in drive_id.bytes().chain(std::iter::once(failures as u8)) {
        hash = hash.rotate_left(5) ^ u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    let spread = (base.as_millis() as u64 / 5).max(1);
    (base + Duration::from_millis(hash % spread)).min(SCAN_RETRY_MAX)
}

fn fail_scan(shared: &Shared, drive_id: &str, internal: &str) {
    let failures = {
        let mut progress = shared.progress.lock().unwrap();
        let Some(p) = progress.get_mut(drive_id) else {
            return;
        };
        p.state = DriveScan::Failed;
        p.retry_at = Some(Instant::now() + scan_retry_delay(drive_id, p.failures));
        p.failures = p.failures.saturating_add(1);
        p.failures
    };
    tracing::warn!(
        drive_id,
        failures,
        error = internal,
        "drive catalog scan failed; retry scheduled"
    );
    *shared.last_error.lock().unwrap() = Some(CatalogError {
        drive_id: drive_id.to_string(),
        message: "Luna couldn't finish reading {drive}. Open the drive's actions in Files and select Rescan, or unplug the drive and plug it in again."
            .to_string(),
    });
}

fn clear_error(shared: &Shared, drive_id: &str) {
    let mut last = shared.last_error.lock().unwrap();
    if last.as_ref().is_some_and(|e| e.drive_id == drive_id) {
        *last = None;
    }
}

fn mark_ready(shared: &Shared, drive_id: &str, dirs: u64) {
    if let Some(p) = shared.progress.lock().unwrap().get_mut(drive_id) {
        p.state = DriveScan::Ready;
        p.dirs = dirs;
        p.failures = 0;
        p.retry_at = None;
    }
    clear_error(shared, drive_id);
}

fn publish_delta(shared: &Shared, content: &ContentIndexer, drive_id: &str, delta: IndexDelta) {
    if delta.is_empty() {
        return;
    }
    let photos = shared.photos();
    for (path, entry) in delta.upserted {
        if entry.kind != "file" {
            continue;
        }
        if let Some(photos) = photos.as_deref() {
            if crate::files::container::is_mailbak_name(&entry.name) {
                photos.mailbak(drive_id, &path);
            } else if entry.name == crate::photos::NO_MEDIA_MARKER {
                photos.folder_policy(drive_id, &parent_of(&path));
            } else if should_index_rel(&path) {
                photos.upsert(drive_id, &path);
            }
        }
    }
    for path in delta.removed {
        // Virtual entries inside an email backup disappear with their backup
        // row; the container-level event above/below owns those photos.
        if crate::files::container::split_ref(&path).is_some() {
            continue;
        }
        let leaf = path.rsplit('/').next().unwrap_or(&path);
        if let Some(photos) = photos.as_deref() {
            if crate::files::container::is_mailbak_name(leaf) {
                photos.mailbak_remove(drive_id, &path);
            } else if leaf == crate::photos::NO_MEDIA_MARKER {
                photos.folder_policy(drive_id, &parent_of(&path));
            } else if should_index_rel(&path) {
                photos.remove(drive_id, &path);
            }
        }
    }
    content.kick(drive_id, false);
}

fn parent_of(path: &str) -> String {
    path.rsplit_once('/').map_or("", |(dir, _)| dir).to_string()
}

/// Read a whole drive's names. One walk feeds the name index and derived
/// changes. Reports success only after a complete, still-mounted pass.
fn run_scan(shared: &Shared, content: &ContentIndexer, drive_id: &str, force: bool) -> bool {
    let Some((root, epoch)) = shared.current_mount(drive_id) else {
        return false;
    };
    *shared.active.lock().unwrap() = Some(drive_id.to_string());
    let mut perf = crate::perf::Timer::new("D4|D6", "files.scan");
    perf.field("drive", drive_id);
    perf.field("force", force);
    set_progress(shared, drive_id, DriveScan::Scanning, Some(0));

    if let Err(e) = crate::drives::drive_db::verify_id(&root, drive_id) {
        if mount_current(shared, drive_id, &root, epoch) {
            fail_scan(shared, drive_id, &e.to_string());
        }
        return false;
    }
    let conn = match crate::drives::drive_db::open(&root) {
        Ok(conn) => conn,
        Err(e) => {
            if mount_current(shared, drive_id, &root, epoch) {
                fail_scan(shared, drive_id, &e.to_string());
            }
            return false;
        }
    };

    let mut visited = 0u64;
    let mut tick = || {
        visited += 1;
        if visited.is_multiple_of(MOUNT_CHECK_EVERY) {
            let current = mount_current(shared, drive_id, &root, epoch);
            let valid = !visited.is_multiple_of(IDENTITY_CHECK_EVERY)
                || crate::drives::drive_db::verify_id(&root, drive_id).is_ok();
            if !current || !valid {
                return false;
            }
        }
        if visited.is_multiple_of(16) {
            set_progress(shared, drive_id, DriveScan::Scanning, Some(visited));
        }
        true
    };
    let mut still_valid = || {
        mount_current(shared, drive_id, &root, epoch)
            && crate::drives::drive_db::verify_id(&root, drive_id).is_ok()
    };
    let mut on_delta = |delta: IndexDelta| {
        // A whole-drive pass reconciles photos once at the end, so no
        // per-file photo events are needed here. Content work follows the
        // changed name rows as usual.
        if !delta.is_empty() {
            content.kick(drive_id, false);
        }
    };
    let result = index::scan_tree_detailed(
        &conn,
        drive_id,
        &root,
        "",
        force,
        &mut tick,
        &mut still_valid,
        &mut on_delta,
    );
    let current = mount_current(shared, drive_id, &root, epoch);
    let result = match result {
        Ok(scan) if scan.complete && current => {
            if let Err(e) = crate::drives::drive_db::verify_id(&root, drive_id) {
                fail_scan(shared, drive_id, &e.to_string());
                return false;
            }
            mark_ready(shared, drive_id, scan.visited);
            if force {
                crate::files::content::clip::retry_paused();
            }
            if let Some(photos) = shared.photos() {
                photos.reconcile(drive_id, force);
            }
            content.kick(drive_id, true);
            true
        }
        Ok(scan) if !current => {
            tracing::debug!(
                drive_id,
                visited = scan.visited,
                "drive scan stopped after unmount"
            );
            false
        }
        Ok(scan) => {
            fail_scan(
                shared,
                drive_id,
                &format!("incomplete scan after {} folders", scan.visited),
            );
            false
        }
        Err(e) if !current => {
            tracing::debug!(drive_id, error = %e, "drive scan stopped after unmount");
            false
        }
        Err(e) => {
            fail_scan(shared, drive_id, &e.to_string());
            false
        }
    };
    perf.field("dirs", visited);
    perf.field("ok", result);
    set_progress(
        shared,
        drive_id,
        if result {
            DriveScan::Ready
        } else if mount_current(shared, drive_id, &root, epoch) {
            DriveScan::Failed
        } else {
            return false;
        },
        Some(visited),
    );
    result
}

/// Re-read one folder and any newly appeared subfolder it lists. Changes go
/// to the same derived listeners as a full scan.
fn run_dirty_refresh(shared: &Shared, content: &ContentIndexer, drive_id: &str, rel: &str) {
    let Some((root, epoch)) = shared.current_mount(drive_id) else {
        return;
    };
    if let Err(e) = crate::drives::drive_db::verify_id(&root, drive_id) {
        if mount_current(shared, drive_id, &root, epoch) {
            fail_scan(shared, drive_id, &e.to_string());
        }
        return;
    }
    let conn = match crate::drives::drive_db::open(&root) {
        Ok(conn) => conn,
        Err(e) => {
            if mount_current(shared, drive_id, &root, epoch) {
                fail_scan(shared, drive_id, &e.to_string());
            }
            return;
        }
    };
    let mut still_valid = || {
        mount_current(shared, drive_id, &root, epoch)
            && crate::drives::drive_db::verify_id(&root, drive_id).is_ok()
    };
    let children =
        match index::sync_dir_detailed(&conn, drive_id, &root, rel, false, &mut still_valid) {
            Ok((children, delta)) => {
                publish_delta(shared, content, drive_id, delta);
                children
            }
            Err(e) => {
                if mount_current(shared, drive_id, &root, epoch) {
                    fail_scan(shared, drive_id, &e.to_string());
                }
                return;
            }
        };
    for child in children {
        if !mount_current(shared, drive_id, &root, epoch) {
            return;
        }
        let known: bool = conn
            .query_row(
                "SELECT 1 FROM indexed_dirs WHERE drive_id = ?1 AND path = ?2",
                rusqlite::params![drive_id, child],
                |_| Ok(()),
            )
            .is_ok();
        if known {
            continue;
        }
        let mut tick = || mount_current(shared, drive_id, &root, epoch);
        let mut valid = || {
            mount_current(shared, drive_id, &root, epoch)
                && crate::drives::drive_db::verify_id(&root, drive_id).is_ok()
        };
        let mut on_delta = |delta: IndexDelta| {
            publish_delta(shared, content, drive_id, delta);
        };
        match index::scan_tree_detailed(
            &conn,
            drive_id,
            &root,
            &child,
            false,
            &mut tick,
            &mut valid,
            &mut on_delta,
        ) {
            Ok(scan) if scan.complete => {}
            Ok(_) => {
                if mount_current(shared, drive_id, &root, epoch) {
                    fail_scan(shared, drive_id, "new subfolder scan was incomplete");
                }
                return;
            }
            Err(e) => {
                if mount_current(shared, drive_id, &root, epoch) {
                    fail_scan(shared, drive_id, &e.to_string());
                }
                return;
            }
        }
    }
}

/// Turn one watcher event into folder refreshes for the catalog worker.
fn handle_watch_event(tx: &Sender<Job>, drive_id: &str, root: &Path, event: notify::Event) {
    if event.need_rescan() {
        let _ = tx.send(Job::Scan {
            drive_id: drive_id.to_string(),
            force: false,
        });
    }
    let listing_changed = matches!(
        event.kind,
        EventKind::Create(_) | EventKind::Remove(_) | EventKind::Any
    ) || matches!(
        event.kind,
        EventKind::Modify(notify::event::ModifyKind::Name(_))
            | EventKind::Access(notify::event::AccessKind::Close(
                notify::event::AccessMode::Write
            ))
    );
    if !listing_changed {
        return;
    }
    let mut folders: Vec<String> = Vec::new();
    for path in event.paths {
        let Ok(rel) = path.strip_prefix(root) else {
            continue;
        };
        let Some(rel) = rel.to_str() else {
            continue;
        };
        let disk_rel = normalize_rel(rel);
        // Private items sit on disk under `.luna-` names; index them by real path.
        let logical = normalize_rel(&crate::private::logical_rel(root, &disk_rel));
        let Some(folder) = search_folder_to_reread(&event.kind, &logical) else {
            continue;
        };
        if !folders.iter().any(|f| f == &folder) {
            folders.push(folder);
        }
    }
    for folder in folders {
        let _ = tx.send(Job::Dirty {
            drive_id: drive_id.to_string(),
            rel: folder,
        });
    }
}

pub fn normalize_rel(rel: &str) -> String {
    rel.trim_matches('/').replace('\\', "/")
}

pub fn join_rel(dir: &str, name: &str) -> String {
    let dir = normalize_rel(dir);
    let name = name.trim_matches('/');
    if dir.is_empty() {
        name.to_string()
    } else {
        format!("{dir}/{name}")
    }
}

/// A path inside one of Luna's own folders on the drive (after private
/// items are mapped back to the names people see).
pub(crate) fn is_internal_rel(rel: &str) -> bool {
    rel.split('/').any(crate::photos::skip_photos_dir)
}

pub fn should_index_rel(rel: &str) -> bool {
    let rel = normalize_rel(rel);
    if rel.is_empty() || crate::files::is_internal_temp(&rel) {
        return false;
    }
    for part in rel.split('/') {
        if crate::photos::skip_photos_dir(part) {
            return false;
        }
    }
    let path = Path::new(&rel);
    crate::photos::is_media(path)
}

/// The on-disk folder search should re-read after a watch event on `rel`,
/// if any: only events that change what a folder lists (names, sizes,
/// times), never each write while a file is still being written (an upload
/// would wake search per chunk), and never Luna's own bookkeeping files.
pub fn search_folder_to_reread(kind: &EventKind, rel: &str) -> Option<String> {
    use notify::event::{AccessKind, AccessMode, ModifyKind};
    let listing_changed = matches!(
        kind,
        EventKind::Create(_)
            | EventKind::Remove(_)
            | EventKind::Modify(ModifyKind::Name(_))
            | EventKind::Access(AccessKind::Close(AccessMode::Write))
    );
    let rel = normalize_rel(rel);
    if !listing_changed
        || rel.is_empty()
        || is_internal_rel(&rel)
        || crate::files::is_internal_temp(&rel)
        // The drive health probe's write test (drives::probe_writable).
        || rel
            .rsplit('/')
            .next()
            .is_some_and(|b| b.starts_with(".luna-write-test."))
    {
        return None;
    }
    Some(rel.rsplit_once('/').map_or("", |(dir, _)| dir).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::search::{self, DriveRef, KindFilter};
    use crate::files::search_rank::Query;

    #[test]
    fn idle_worker_blocks_until_work_is_due() {
        let mut scans = VecDeque::new();
        let mut dirty = HashMap::new();
        assert_eq!(next_wait(&scans, &dirty), None);
        dirty.insert(("d".to_string(), "a".to_string()), Instant::now());
        let wait = next_wait(&scans, &dirty).unwrap();
        assert!(wait > Duration::ZERO && wait <= DIRTY_DEBOUNCE);
        dirty.insert(
            ("d".to_string(), "b".to_string()),
            Instant::now() - DIRTY_DEBOUNCE * 2,
        );
        assert_eq!(next_wait(&scans, &dirty), Some(Duration::ZERO));
        dirty.clear();
        scans.push_back(("d".to_string(), false));
        assert_eq!(next_wait(&scans, &dirty), Some(Duration::ZERO));
    }

    fn make_drive(dir: &Path) -> PathBuf {
        let root = dir.join("drive");
        std::fs::create_dir_all(&root).unwrap();
        let marker = luna_core::marker::Marker::new("d1", "D");
        let conn = crate::drives::drive_db::create(
            &root,
            &marker,
            &luna_core::marker::pick_prefix(&root).unwrap(),
        )
        .unwrap();
        drop(conn);
        root
    }

    fn found(root: &Path, q: &str) -> Vec<String> {
        let drives = [DriveRef {
            id: "d1".into(),
            mount: root.to_path_buf(),
        }];
        search::search_all(&drives, &Query::new(q), KindFilter::All)
            .unwrap()
            .0
            .into_iter()
            .map(|c| c.hit.name)
            .collect()
    }

    /// Waits for `ok`, up to a cap that only matters when something is really
    /// stuck: it returns the moment the condition holds, so a loaded machine just
    /// takes longer instead of failing (a fixed 10s once timed out under load).
    fn wait_for(what: &str, ok: impl FnMut() -> bool) {
        assert!(
            crate::testutil::wait_until(Duration::from_secs(30), ok),
            "timed out waiting for {what}"
        );
    }

    #[test]
    fn forced_scan_of_an_unchanged_drive_emits_no_changes() {
        let dir = tempfile::tempdir().unwrap();
        let root = make_drive(dir.path());
        std::fs::create_dir_all(root.join("Photos")).unwrap();
        std::fs::write(root.join("Photos/a.jpg"), b"bytes").unwrap();
        let conn = crate::drives::drive_db::open(&root).unwrap();
        let mut first = index::IndexDelta::default();
        let scan = index::scan_tree_detailed(
            &conn,
            "d1",
            &root,
            "",
            false,
            &mut || true,
            &mut || true,
            &mut |delta| first.extend(delta),
        )
        .unwrap();
        assert!(scan.complete);
        assert!(
            first
                .upserted
                .iter()
                .any(|(path, _)| path == "Photos/a.jpg")
        );

        let mut again = index::IndexDelta::default();
        let scan = index::scan_tree_detailed(
            &conn,
            "d1",
            &root,
            "",
            true,
            &mut || true,
            &mut || true,
            &mut |delta| again.extend(delta),
        )
        .unwrap();
        assert!(scan.complete);
        assert!(again.upserted.is_empty(), "{:?}", again.upserted);
        assert!(again.removed.is_empty(), "{:?}", again.removed);
    }

    #[test]
    fn scans_whole_drive_so_unvisited_folders_are_searchable() {
        let dir = tempfile::tempdir().unwrap();
        let root = make_drive(dir.path());
        std::fs::create_dir_all(root.join("a/b/deep folder")).unwrap();
        std::fs::write(root.join("a/b/deep folder/tax return.pdf"), b"x").unwrap();

        let indexer = SearchIndexer::start();
        indexer.watch_mount("d1", root.clone());
        wait_for("the first scan", || {
            let s = indexer.status();
            !s.scanning && s.drives_done == 1
        });

        assert_eq!(found(&root, "tax return"), ["tax return.pdf"]);
        assert_eq!(found(&root, "deep folder"), ["deep folder"]);
        assert!(indexer.status().dirs_indexed >= 4);
    }

    #[test]
    fn a_nudged_folder_catches_new_and_removed_files_and_folders() {
        let dir = tempfile::tempdir().unwrap();
        let root = make_drive(dir.path());
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::write(root.join("docs/old.txt"), b"x").unwrap();
        let indexer = SearchIndexer::start();
        indexer.watch_mount("d1", root.clone());
        wait_for("the first scan", || !indexer.status().scanning);
        assert_eq!(found(&root, "old"), ["old.txt"]);

        std::fs::remove_file(root.join("docs/old.txt")).unwrap();
        std::fs::create_dir_all(root.join("docs/fresh dir/inner")).unwrap();
        std::fs::write(root.join("docs/fresh dir/inner/brand new.txt"), b"x").unwrap();
        indexer.mark_dirty("d1", "docs");
        wait_for("the refresh", || !found(&root, "brand new").is_empty());
        assert!(found(&root, "old").is_empty());
        assert_eq!(found(&root, "fresh dir"), ["fresh dir"]);
        assert_eq!(found(&root, "inner"), ["inner"]);
    }

    #[test]
    fn a_rescan_drops_folders_deleted_behind_luna() {
        let dir = tempfile::tempdir().unwrap();
        let root = make_drive(dir.path());
        std::fs::create_dir_all(root.join("gone/sub")).unwrap();
        std::fs::write(root.join("gone/sub/ghost.txt"), b"x").unwrap();
        let indexer = SearchIndexer::start();
        indexer.watch_mount("d1", root.clone());
        wait_for("the first scan", || !indexer.status().scanning);
        assert_eq!(found(&root, "ghost"), ["ghost.txt"]);

        std::fs::remove_dir_all(root.join("gone")).unwrap();
        indexer.rescan(vec![("d1".into(), root.clone())], false);
        wait_for("the rescan", || found(&root, "ghost").is_empty());
    }

    #[test]
    fn hidden_folders_are_not_searched_even_when_read() {
        let dir = tempfile::tempdir().unwrap();
        let root = make_drive(dir.path());
        std::fs::create_dir_all(root.join(".cache")).unwrap();
        std::fs::write(root.join(".cache/blob.bin"), b"x").unwrap();
        let indexer = SearchIndexer::start();
        indexer.watch_mount("d1", root.clone());
        wait_for("the first scan", || !indexer.status().scanning);
        assert!(found(&root, "blob").is_empty());
    }

    #[test]
    fn a_missing_drive_keeps_its_index() {
        let dir = tempfile::tempdir().unwrap();
        let root = make_drive(dir.path());
        std::fs::write(root.join("keep me.txt"), b"x").unwrap();
        let indexer = SearchIndexer::start();
        indexer.watch_mount("d1", root.clone());
        wait_for("the first scan", || !indexer.status().scanning);

        let conn = crate::drives::drive_db::open(&root).unwrap();
        let moved = dir.path().join("moved");
        std::fs::rename(&root, &moved).unwrap();
        assert!(index::sync_dir(&conn, "d1", &root, "", true).is_err());
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM index_entries", [], |r| r.get(0))
            .unwrap();
        assert!(n >= 1, "unplugging a drive must not wipe its index");
    }

    #[test]
    fn a_drive_that_cannot_be_opened_is_reported_not_called_done() {
        let dir = tempfile::tempdir().unwrap();
        let indexer = SearchIndexer::start();
        indexer.watch_mount("gone", dir.path().join("missing"));
        wait_for("the failed scan", || !indexer.status().scanning);
        let status = indexer.status();
        assert_eq!(status.drives_failed, 1);
        assert_eq!(status.failed_drives, ["gone"]);
        assert_eq!(status.drives_done, 0);
        assert_eq!(
            indexer.scan_error().as_ref().map(|e| e.drive_id.as_str()),
            Some("gone")
        );

        // Unplug / remove drops the failure with the mount.
        indexer.unwatch_mount("gone");
        assert_eq!(indexer.status().drives_failed, 0);
        assert!(indexer.scan_error().is_none());
    }
}

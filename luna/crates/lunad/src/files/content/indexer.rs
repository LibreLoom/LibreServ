//! The background worker that reads files' words.
//!
//! It follows the name indexer: once a drive has been read (or a folder on
//! it re-read), the files whose text is missing or out of date are read one
//! at a time — documents first, newest first — through the sandboxed
//! extractors. It waits when the box is short on memory, stops a drive's
//! pass the moment the drive goes away, and keeps per-drive counts for the
//! "still reading" notice.
//!
//! Mail in an email backup (`.lunamailbak`) is listed as virtual files under
//! the backup (see [`crate::files::container`]). A message is parsed and
//! cleaned here — quoted reply history and signatures are cut off, and a copy
//! filed in two folders is read once — while its attachments go through the
//! same sandboxed extractors and OCR as any other file. The words still live
//! in the drive's own `content_fts`, never inside the backup.

use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use rusqlite::{Connection, params, params_from_iter};

use super::extract::TextSink;
use super::formats::{self, Format};
use super::meaning;
use super::photos;
use super::store::{self, Pending, State};
use super::worker::{self, Outcome};
use crate::files::container;
use crate::mailbak::mime as mail;

/// Files fetched per query; small so a re-read folder jumps the queue soon.
const BATCH: usize = 32;
/// Read records collected before one drive-microdb commit.
const RECORD_GROUP: usize = 8;
/// Extracted text bytes held before one commit, to stay inside the memory budget.
const RECORD_TEXT_BYTES: usize = 4 * 1024 * 1024;
/// Below this much free memory the reader waits instead of starting a file.
const MIN_FREE_BYTES: u64 = 320 * 1024 * 1024;
/// How long to wait for memory before giving the pass up until next time.
const MEMORY_WAIT: Duration = Duration::from_secs(5);
const MEMORY_TRIES: u32 = 24;
/// A breath between files, so a slow disk keeps serving people first.
const PACE: Duration = Duration::from_millis(15);
/// Files embedded per step of the meaning top-up.
const MEANING_STEP: usize = 16;
/// Photos embedded per step of the photo-search top-up.
const PHOTO_STEP: usize = 8;
/// Photos face-scanned per step, so unmounts and low memory stop it soon.
const FACE_STEP: usize = 2;
/// The largest raw message parsed for its words. The sync keeps messages
/// under its own 64 MiB literal cap; anything past this is not worth a read.
const MAX_MESSAGE_BYTES: u64 = 64 * 1024 * 1024;
/// First automatic retry after a transient pass failure, doubled per attempt
/// and capped. Photo-search retries use the same schedule.
const RETRY_BASE: Duration = Duration::from_secs(30);
const RETRY_MAX: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, Copy)]
struct Retry {
    at: Instant,
    full: bool,
}

/// Bounded exponential backoff with a small deterministic jitter per drive,
/// so several drives failing together do not retry in lockstep.
fn retry_delay(drive_id: &str, attempt: u32) -> Duration {
    let exp = attempt.min(10);
    let base = RETRY_BASE.saturating_mul(1u32 << exp).min(RETRY_MAX);
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    (drive_id, attempt).hash(&mut hasher);
    let spread = (base.as_millis() as u64 / 5).max(1);
    let jitter = Duration::from_millis(hasher.finish() % spread);
    (base + jitter).min(RETRY_MAX)
}

enum Msg {
    Kick { drive_id: String, full: bool },
}

#[derive(Debug, Clone, Copy, Default)]
struct DriveProgress {
    reading: bool,
    left: u64,
}

/// What `GET /api/v1/search` reports about reading files' contents.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ContentStatus {
    /// Some drive still has files whose words aren't searchable yet.
    pub reading: bool,
    /// Files still waiting across all drives.
    pub files_left: u64,
}

#[derive(Default)]
struct Shared {
    mounts: Mutex<HashMap<String, PathBuf>>,
    progress: Mutex<HashMap<String, DriveProgress>>,
    /// House database, used to link named people across drives while
    /// scanning faces. Locked only around each save, never during inference.
    house_db: Mutex<Option<Arc<crate::Db>>>,
}

/// The email backups one pass has opened, plus the message bodies it has
/// already indexed. A backup is opened once and kept for the whole pass, so a
/// mailbox of 50,000 messages costs one SQLite connection, not 50,000.
#[derive(Default)]
struct Containers {
    open: HashMap<String, Option<container::Container>>,
    /// Thread and digest of every clean body already indexed in this pass.
    /// The same message filed in two folders (Inbox and Archive) is read once.
    bodies: HashSet<(String, [u8; 32])>,
}

/// Open (or reuse) one backup. A backup that cannot be read is remembered as
/// unreadable, so one broken file doesn't log an error for every message in
/// it. Split from [`Containers`] so the open cache and the body set can be
/// borrowed at the same time.
fn open_backup<'a>(
    open: &'a mut HashMap<String, Option<container::Container>>,
    root: &Path,
    container_rel: &str,
) -> Option<&'a container::Container> {
    open.entry(container_rel.to_string())
        .or_insert_with(
            || match container::Container::open_in_drive(root, container_rel) {
                Ok(tree) => Some(tree),
                Err(e) => {
                    tracing::debug!(
                        path = container_rel,
                        error = %e,
                        "email backup was not opened for text search"
                    );
                    None
                }
            },
        )
        .as_ref()
}

pub struct ContentIndexer {
    tx: Sender<Msg>,
    shared: Arc<Shared>,
}

static NUDGE: Mutex<Option<Sender<Msg>>> = Mutex::new(None);

/// Ask the content reader to look at a drive again (Photos calls this
/// after making thumbnails, which photo search reads). A no-op when no
/// reader runs.
pub fn nudge_drive(drive_id: &str) {
    if let Some(tx) = NUDGE.lock().unwrap().as_ref() {
        let _ = tx.send(Msg::Kick {
            drive_id: drive_id.to_string(),
            full: false,
        });
    }
}

impl ContentIndexer {
    pub fn start() -> Arc<Self> {
        let (tx, rx) = mpsc::channel::<Msg>();
        let shared = Arc::new(Shared::default());
        let worker_shared = shared.clone();
        thread::Builder::new()
            .name("luna-content-indexer".into())
            .spawn(move || run(rx, worker_shared))
            .expect("spawn content indexer");
        *NUDGE.lock().unwrap() = Some(tx.clone());
        Arc::new(Self { tx, shared })
    }

    /// Give the content worker the house database for people scanning.
    pub fn set_house_db(&self, db: Arc<crate::Db>) {
        *self
            .shared
            .house_db
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(db);
    }

    pub fn watch_mount(&self, drive_id: &str, mount: PathBuf) {
        self.shared
            .mounts
            .lock()
            .unwrap()
            .insert(drive_id.to_string(), mount);
    }

    pub fn unwatch_mount(&self, drive_id: &str) {
        self.shared.mounts.lock().unwrap().remove(drive_id);
        self.shared.progress.lock().unwrap().remove(drive_id);
    }

    /// Look for unread files on a drive. `full` follows a whole-drive read,
    /// when files missing from the index are really gone and their text can
    /// be dropped.
    pub fn kick(&self, drive_id: &str, full: bool) {
        let _ = self.tx.send(Msg::Kick {
            drive_id: drive_id.to_string(),
            full,
        });
    }

    pub fn status(&self) -> ContentStatus {
        let progress = self.shared.progress.lock().unwrap();
        ContentStatus {
            reading: progress.values().any(|p| p.reading && p.left > 0),
            files_left: progress.values().map(|p| p.left).sum(),
        }
    }
}

fn run(rx: mpsc::Receiver<Msg>, shared: Arc<Shared>) {
    let mut queued: Vec<(String, bool)> = Vec::new();
    // Drives whose "tool was missing" rows got a retry since start.
    let mut retried: HashSet<String> = HashSet::new();
    // Transient pass failures retry with capped backoff instead of waiting
    // for the next periodic drive scan.
    let mut retries: HashMap<String, Retry> = HashMap::new();
    let mut attempts: HashMap<String, u32> = HashMap::new();
    loop {
        // Sleep until a kick arrives or the earliest retry is due.
        if queued.is_empty() {
            let next = retries
                .values()
                .map(|r| r.at.saturating_duration_since(Instant::now()))
                .min();
            let received = match next {
                None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
                Some(wait) => rx.recv_timeout(wait),
            };
            match received {
                Ok(msg) => receive(msg, &mut queued, &mut retries, &mut attempts),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
        while let Ok(msg) = rx.try_recv() {
            receive(msg, &mut queued, &mut retries, &mut attempts);
        }
        let now = Instant::now();
        let due: Vec<(String, Retry)> = retries
            .iter()
            .filter(|(_, r)| r.at <= now)
            .map(|(id, r)| (id.clone(), *r))
            .collect();
        for (drive_id, retry) in due {
            retries.remove(&drive_id);
            if !queued.iter().any(|(id, _)| *id == drive_id) {
                queued.push((drive_id, retry.full));
            }
        }
        if queued.is_empty() {
            continue;
        }
        let (drive_id, full) = queued.remove(0);
        let Some(root) = shared.mounts.lock().unwrap().get(&drive_id).cloned() else {
            retries.remove(&drive_id);
            attempts.remove(&drive_id);
            continue;
        };
        // Part of the first scan (D4). Small nudges log at debug only.
        let mut perf = if full {
            crate::perf::Timer::new("D4", "files.content")
        } else {
            crate::perf::Timer::debug("D4", "files.content")
        };
        perf.field("drive", &drive_id);
        perf.field("full", full);
        match pass(
            &shared,
            &drive_id,
            &root,
            full,
            &mut retried,
            &rx,
            &mut queued,
        ) {
            Ok(needs_retry) => {
                if needs_retry && still_mounted(&shared, &drive_id, &root) {
                    let attempt = attempts.entry(drive_id.clone()).or_insert(0);
                    let n = *attempt;
                    *attempt = attempt.saturating_add(1);
                    retries.insert(
                        drive_id.clone(),
                        Retry {
                            at: Instant::now() + retry_delay(&drive_id, n),
                            full: false,
                        },
                    );
                } else {
                    retries.remove(&drive_id);
                    if !needs_retry {
                        attempts.remove(&drive_id);
                    }
                }
            }
            Err(e) => {
                tracing::debug!(drive_id, error = %e, "content reading stopped");
                perf.field("stopped", true);
                if still_mounted(&shared, &drive_id, &root) {
                    let attempt = attempts.entry(drive_id.clone()).or_insert(0);
                    let n = *attempt;
                    *attempt = attempt.saturating_add(1);
                    retries.insert(
                        drive_id.clone(),
                        Retry {
                            at: Instant::now() + retry_delay(&drive_id, n),
                            full,
                        },
                    );
                } else {
                    retries.remove(&drive_id);
                    attempts.remove(&drive_id);
                }
            }
        }
        drop(perf);
        if let Some(p) = shared.progress.lock().unwrap().get_mut(&drive_id) {
            p.reading = false;
        }
    }
}

fn receive(
    msg: Msg,
    queued: &mut Vec<(String, bool)>,
    retries: &mut HashMap<String, Retry>,
    attempts: &mut HashMap<String, u32>,
) {
    let Msg::Kick { ref drive_id, .. } = msg;
    retries.remove(drive_id);
    attempts.remove(drive_id);
    queue(msg, queued);
}

fn queue(msg: Msg, queued: &mut Vec<(String, bool)>) {
    let Msg::Kick { drive_id, full } = msg;
    match queued.iter_mut().find(|(id, _)| *id == drive_id) {
        Some((_, f)) => *f |= full,
        None => queued.push((drive_id, full)),
    }
}

fn still_mounted(shared: &Shared, drive_id: &str, root: &Path) -> bool {
    shared
        .mounts
        .lock()
        .unwrap()
        .get(drive_id)
        .map(PathBuf::as_path)
        == Some(root)
}

fn set_progress(shared: &Shared, drive_id: &str, f: impl FnOnce(&mut DriveProgress)) {
    let mut progress = shared.progress.lock().unwrap();
    f(progress.entry(drive_id.to_string()).or_default());
}

/// Read every pending file on one drive.
fn pass(
    shared: &Shared,
    drive_id: &str,
    root: &Path,
    full: bool,
    retried: &mut HashSet<String>,
    rx: &mpsc::Receiver<Msg>,
    queued: &mut Vec<(String, bool)>,
) -> anyhow::Result<bool> {
    let conn = crate::drives::drive_db::open(root)?;
    // A folder or backup kept out of search loses the words read before it
    // was excluded, and mail read again when it is included once more.
    sweep_excluded(&conn, drive_id, root)?;
    let ocr = super::ocr::available();
    if retried.insert(drive_id.to_string()) {
        if crate::sandbox::which("pdftotext").is_some() {
            store::retry_unavailable(&conn, drive_id, Format::Pdf)?;
        }
        if ocr {
            store::retry_unavailable(&conn, drive_id, Format::Image)?;
        }
    }
    // A backup stopped at its per-pass read budget is picked up here, with a
    // fresh budget, instead of staying failed forever.
    requeue_budget_deferred(&conn, drive_id)?;
    // Photo search can release camera photos to OCR, so a second round
    // reads those.
    let mut containers = Containers::default();
    let mut photo_retry = false;
    for _round in 0..2 {
        requeue_photos_deferred(&conn, drive_id)?;
        let left = store::pending_count(&conn, drive_id, ocr)?
            + meaning::backfill_left(&conn, drive_id)?
            + photos::pending_count(&conn);
        set_progress(shared, drive_id, |p| {
            p.reading = true;
            p.left = left;
        });
        loop {
            let batch = store::pending(&conn, drive_id, ocr, BATCH)?;
            if batch.is_empty() {
                break;
            }
            let mut records: Vec<(Pending, ReadRecord)> = Vec::new();
            let mut record_bytes = 0usize;
            for file in batch {
                if !still_mounted(shared, drive_id, root) {
                    flush_records(&conn, drive_id, &mut records, &mut record_bytes)?;
                    return Ok(false);
                }
                // Other drives' kicks wait; this drive's re-kicks are absorbed.
                while let Ok(msg) = rx.try_recv() {
                    queue(msg, queued);
                }
                if !wait_for_memory() {
                    flush_records(&conn, drive_id, &mut records, &mut record_bytes)?;
                    anyhow::bail!("not enough free memory to read files");
                }
                let record = read_one_record(&conn, drive_id, root, &file, &mut containers);
                record_bytes += record.text.as_ref().map_or(0, String::len);
                records.push((file, record));
                if records.len() >= RECORD_GROUP || record_bytes >= RECORD_TEXT_BYTES {
                    flush_records(&conn, drive_id, &mut records, &mut record_bytes)?;
                }
                set_progress(shared, drive_id, |p| p.left = p.left.saturating_sub(1));
                thread::sleep(PACE);
            }
            flush_records(&conn, drive_id, &mut records, &mut record_bytes)?;
        }
        // Meaning vectors for the text read so far (and for text read before
        // the model was installed). In small steps, so an unplug stops it soon.
        loop {
            if !still_mounted(shared, drive_id, root) {
                return Ok(false);
            }
            let done = meaning::backfill(&conn, drive_id, MEANING_STEP)?;
            if done == 0 {
                break;
            }
            set_progress(shared, drive_id, |p| {
                p.left = p.left.saturating_sub(done as u64)
            });
            thread::sleep(PACE);
        }
        // What Photos' thumbnails show.
        loop {
            if !still_mounted(shared, drive_id, root) {
                return Ok(false);
            }
            if !wait_for_memory() {
                anyhow::bail!("not enough free memory for photo search");
            }
            let mounted = || still_mounted(shared, drive_id, root);
            let step = photos::backfill(&conn, drive_id, root, PHOTO_STEP, &mounted)?;
            photo_retry |= step.blocked;
            if step.done == 0 || !mounted() {
                break;
            }
            set_progress(shared, drive_id, |p| {
                p.left = p.left.saturating_sub(step.done as u64)
            });
        }
        // Camera photos that photo search just judged to be documents are
        // pending again now; read them in a second round.
        requeue_photos_deferred(&conn, drive_id)?;
        if store::pending_count(&conn, drive_id, ocr)? == 0 {
            break;
        }
    }
    // People in photos: scan thumbnails once Photos has made them. Runs only
    // with the worker, models and memory for the 1 GB tier; a missing worker
    // costs nothing at boot.
    let mut face_retry = false;
    if super::faces::available() && crate::photos::faces::runtime_enabled() {
        let mounts: Vec<(String, PathBuf)> = shared
            .mounts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|(id, mount)| (id.clone(), mount.clone()))
            .collect();
        let house_db = shared
            .house_db
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        loop {
            if !still_mounted(shared, drive_id, root) {
                return Ok(false);
            }
            if !crate::photos::faces::runtime_enabled() {
                break;
            }
            if super::faces::pending_count(&conn) == 0 {
                break;
            }
            if !wait_for_memory() {
                anyhow::bail!("not enough free memory for people scanning");
            }
            let mounted = || still_mounted(shared, drive_id, root);
            let done = super::faces::backfill(
                &conn,
                house_db.as_ref(),
                &mounts,
                drive_id,
                root,
                FACE_STEP,
                &mounted,
            )?;
            if done == 0 {
                // A resting worker or low-memory start check leaves photos
                // pending; retry soon instead of waiting for another kick.
                if super::faces::pending_count(&conn) > 0 {
                    face_retry = true;
                }
                break;
            }
        }
    }
    if full {
        photos::sweep(&conn)?;
        if let Err(e) = crate::photos::faces::sweep_missing(&conn) {
            tracing::warn!(error = %e, "could not sweep face data for removed photos");
        }
        let gone = store::sweep_orphans(&conn, drive_id)?;
        if gone > 0 {
            tracing::debug!(drive_id, gone, "dropped text of deleted files");
        }
    }
    set_progress(shared, drive_id, |p| p.left = 0);
    Ok(
        (photo_retry || face_retry || photos::retryable_backlog(&conn))
            && still_mounted(shared, drive_id, root),
    )
}

fn wait_for_memory() -> bool {
    // Tests must not depend on how much RAM the machine running them has free:
    // on a box under memory pressure the guard below would pause the indexer and
    // a test waiting on it timed out (the guard itself is tested with a stub).
    #[cfg(test)]
    let available = || u64::MAX;
    #[cfg(not(test))]
    let available = || crate::budget::meminfo().available_bytes;
    wait_for_memory_with(available, MEMORY_WAIT)
}

/// Waits (up to `MEMORY_TRIES` pauses) for `MIN_FREE_BYTES` of available
/// memory; false means it never came.
fn wait_for_memory_with(available: impl Fn() -> u64, pause: Duration) -> bool {
    for _ in 0..MEMORY_TRIES {
        if available() >= MIN_FREE_BYTES {
            return true;
        }
        thread::sleep(pause);
    }
    false
}

/// What reading one file produced, before it is saved to the drive microdb.
struct ReadRecord {
    state: State,
    detail: String,
    text: Option<String>,
}

/// One batch's unsaved records: written in small groups with one commit each.
fn flush_records(
    conn: &Connection,
    drive_id: &str,
    records: &mut Vec<(Pending, ReadRecord)>,
    record_bytes: &mut usize,
) -> anyhow::Result<()> {
    if records.is_empty() {
        return Ok(());
    }
    let mut tx = conn.unchecked_transaction()?;
    for (file, record) in records.iter() {
        let saved = {
            let sp = tx.savepoint()?;
            match store::record_in_tx(
                &sp,
                drive_id,
                file,
                record.state,
                &record.detail,
                record.text.as_deref(),
            ) {
                Ok(_) => {
                    sp.commit()?;
                    Ok(())
                }
                Err(e) => {
                    sp.rollback()?;
                    Err(e)
                }
            }
        };
        if let Err(e) = saved {
            // Keep the files recorded before the failure; the failing one and
            // the rest of the batch are not written.
            tx.commit()?;
            records.clear();
            *record_bytes = 0;
            return Err(e);
        }
    }
    tx.commit()?;
    records.clear();
    *record_bytes = 0;
    Ok(())
}

/// Read one file and save the result.
fn read_one(
    conn: &Connection,
    drive_id: &str,
    root: &Path,
    file: &Pending,
    containers: &mut Containers,
) -> anyhow::Result<()> {
    let record = read_one_record(conn, drive_id, root, file, containers);
    store::record(
        conn,
        drive_id,
        file,
        record.state,
        &record.detail,
        record.text.as_deref(),
    )?;
    Ok(())
}

/// Read one file without writing its result.
fn read_one_record(
    conn: &Connection,
    drive_id: &str,
    root: &Path,
    file: &Pending,
    containers: &mut Containers,
) -> ReadRecord {
    let record = |state: State, detail: &str, text: Option<String>| ReadRecord {
        state,
        detail: detail.to_string(),
        text,
    };
    let rel = file.rel();
    // Hidden folders and Luna's own bookkeeping are never searched, so
    // their files are never read.
    if rel.split('/').any(|seg| seg.starts_with('.')) || crate::files::is_internal_temp(&rel) {
        return record(State::Skipped, "", None);
    }
    // A folder marked `.noindex`, or a backup whose "Search this backup from
    // anywhere" is off, is never read. Text read before it was excluded is
    // dropped by `sweep_excluded`.
    if crate::photos::excluded_from(root, &rel, crate::photos::IndexPart::Search) {
        return record(State::Skipped, EXCLUDED_DETAIL, None);
    }
    // An email backup is one SQLite database: its bytes are not words, and
    // its mail is read as virtual files below.
    if container::is_mailbak_name(&file.name) {
        return record(State::Skipped, "email backup", None);
    }
    if let Some((container_rel, inner)) = container::split_ref(&rel) {
        let disk = root.join(crate::private::disk_rel(root, container_rel));
        match std::fs::metadata(&disk) {
            Ok(meta) if meta.is_file() => {
                return read_virtual(root, file, containers, container_rel, inner);
            }
            // A folder whose name happens to end in `.lunamailbak`: what is
            // inside it are real files, read from the disk.
            Ok(_) => {}
            Err(_) => return record(State::Skipped, "email backup is gone", None),
        }
    }
    let Some(format) = formats::format_for(&file.name) else {
        return record(State::Skipped, "", None);
    };
    if format == Format::Image
        && let Some(why) = ocr_wait(conn, &rel, &file.name)
    {
        return record(State::Deferred, why, None);
    }
    let path = match luna_core::path::resolve_child_nofollow(root, &rel) {
        Ok(p) => p,
        Err(e) => return record(State::Failed, &format!("open: {e}"), None),
    };
    match std::fs::symlink_metadata(&path) {
        Ok(m) if m.is_file() => {}
        _ => return record(State::Skipped, "not a regular file", None),
    }
    let outcome = worker::extract_file(&path, format, file.size.max(0) as u64);
    match outcome {
        Outcome::Text(text) if text.trim().is_empty() => record(State::Empty, "", None),
        Outcome::Text(text) => record(State::Text, "", Some(text)),
        Outcome::Protected => record(State::Protected, "", None),
        Outcome::TooBig => record(State::TooBig, "", None),
        Outcome::Unavailable => record(State::Unavailable, "", None),
        Outcome::Failed(why) => {
            tracing::debug!(drive_id, path = %rel, why, "could not read file contents");
            record(State::Failed, &why, None)
        }
    }
}

/// Written into `content_docs.detail` for a row whose words were dropped
/// because its folder or backup is kept out of search.
const EXCLUDED_DETAIL: &str = "excluded from search";
/// Rows changed per statement when excluded text is dropped or read again.
const EXCLUDE_CHUNK: usize = 400;

/// Drop the words of files in a folder or backup that is kept out of search,
/// and read them again when the exclusion is lifted.
///
/// One read of the drive's text rows; markers and backup switches are checked
/// once per distinct folder or backup, and only rows whose state changes are
/// written. A file excluded before it was ever read never gets a text row
/// (`read_one` skips it), so this only cleans up what was read earlier.
fn sweep_excluded(conn: &Connection, drive_id: &str, root: &Path) -> anyhow::Result<()> {
    let rows: Vec<(i64, String, String, String, String)> = {
        let mut stmt = conn.prepare_cached(
            "SELECT id, parent, name, state, detail FROM content_docs WHERE drive_id = ?1",
        )?;
        stmt.query_map(params![drive_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .collect::<Result<Vec<_>, _>>()?
    };
    let mut folders: HashMap<String, bool> = HashMap::new();
    let mut backups: HashMap<String, bool> = HashMap::new();
    let mut drop_text: Vec<i64> = Vec::new();
    let mut bring_back: Vec<i64> = Vec::new();
    for (id, parent, name, state, detail) in rows {
        let rel = if parent.is_empty() {
            name
        } else {
            format!("{parent}/{name}")
        };
        let excluded = match container::split_ref(&rel) {
            Some((container_rel, _)) => {
                *backups.entry(container_rel.to_string()).or_insert_with(|| {
                    crate::photos::excluded_from(
                        root,
                        container_rel,
                        crate::photos::IndexPart::Search,
                    )
                })
            }
            None => *folders.entry(parent.clone()).or_insert_with(|| {
                crate::photos::excluded_from(root, &parent, crate::photos::IndexPart::Search)
            }),
        };
        let marked = state == "skipped" && detail == EXCLUDED_DETAIL;
        if excluded && !marked {
            drop_text.push(id);
        } else if !excluded && marked {
            bring_back.push(id);
        }
    }
    forget_text(conn, drive_id, &drop_text)?;
    read_again(conn, drive_id, &bring_back)?;
    Ok(())
}

/// Drop the stored words and vectors of `ids` and mark them skipped.
fn forget_text(conn: &Connection, drive_id: &str, ids: &[i64]) -> anyhow::Result<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    for chunk in ids.chunks(EXCLUDE_CHUNK) {
        let list = placeholders(chunk.len());
        tx.execute(
            &format!("DELETE FROM content_fts WHERE rowid IN ({list})"),
            params_from_iter(chunk.iter()),
        )?;
        tx.execute(
            &format!("DELETE FROM content_vecs WHERE doc_id IN ({list})"),
            params_from_iter(chunk.iter()),
        )?;
        tx.execute(
            &format!("DELETE FROM content_meaning WHERE doc_id IN ({list})"),
            params_from_iter(chunk.iter()),
        )?;
        let mut values: Vec<&dyn rusqlite::ToSql> = vec![&EXCLUDED_DETAIL, &drive_id];
        values.extend(chunk.iter().map(|id| id as &dyn rusqlite::ToSql));
        tx.execute(
            &format!(
                "UPDATE content_docs SET state = 'skipped', detail = ?1
                  WHERE drive_id = ?2 AND id IN ({list})"
            ),
            values.as_slice(),
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// Queue `ids` to be read again on this pass or a later one.
fn read_again(conn: &Connection, drive_id: &str, ids: &[i64]) -> anyhow::Result<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    for chunk in ids.chunks(EXCLUDE_CHUNK) {
        let list = placeholders(chunk.len());
        let mut values: Vec<&dyn rusqlite::ToSql> = vec![&drive_id];
        values.extend(chunk.iter().map(|id| id as &dyn rusqlite::ToSql));
        tx.execute(
            &format!(
                "UPDATE content_docs SET version = 0, detail = ''
                  WHERE drive_id = ?1 AND id IN ({list})"
            ),
            values.as_slice(),
        )?;
    }
    tx.commit()?;
    Ok(())
}

fn placeholders(count: usize) -> String {
    vec!["?"; count].join(", ")
}

/// Read one file inside an email backup: a message as its cleaned words, or
/// an attachment through the usual sandboxed extractors and OCR.
fn read_virtual(
    root: &Path,
    file: &Pending,
    containers: &mut Containers,
    container_rel: &str,
    inner: &str,
) -> ReadRecord {
    let record = |state: State, detail: &str, text: Option<String>| ReadRecord {
        state,
        detail: detail.to_string(),
        text,
    };
    let Containers { open, bodies } = containers;
    let Some(tree) = open_backup(open, root, container_rel) else {
        return record(State::Skipped, "email backup is unreadable", None);
    };
    let entry = match tree.stat(inner) {
        Ok(Some(entry)) => entry,
        Ok(None) => return record(State::Skipped, "no longer in the backup", None),
        Err(crate::mailbak::errors::MailbakError::OverBudget) => {
            return record(State::Deferred, "read budget", None);
        }
        Err(e) => return record(State::Failed, &format!("read: {e}"), None),
    };
    match entry.kind {
        container::VirtualKind::Folder => record(State::Skipped, "folder", None),
        container::VirtualKind::Message => read_message(tree, inner, &entry, bodies),
        container::VirtualKind::Attachment => {
            read_attachment(root, file, tree, inner, &entry)
        }
    }
}

/// Index one message as the words a person would search for: its subject and
/// people, then its clean body with quoted reply history and the signature
/// cut off. A copy of the same body in the same thread is not read twice.
fn read_message(
    tree: &container::Container,
    inner: &str,
    entry: &container::VirtualEntry,
    bodies: &mut HashSet<(String, [u8; 32])>,
) -> ReadRecord {
    let record = |state: State, detail: &str, text: Option<String>| ReadRecord {
        state,
        detail: detail.to_string(),
        text,
    };
    if entry.size > MAX_MESSAGE_BYTES {
        return record(State::TooBig, "", None);
    }
    let raw = match tree.read(inner) {
        Ok(raw) => raw,
        Err(crate::mailbak::errors::MailbakError::OverBudget) => {
            return record(State::Deferred, "read budget", None);
        }
        Err(e) => return record(State::Failed, &format!("open: {e}"), None),
    };
    let parsed = mail::parse(&raw);
    let body = mail::clean_text(&parsed);
    if !body.trim().is_empty() {
        let digest = *blake3::hash(body.as_bytes()).as_bytes();
        if !bodies.insert((parsed.thread_key.clone(), digest)) {
            return record(State::Empty, "same as another copy in its thread", None);
        }
    }
    let mut sink = TextSink::new();
    sink.push(&header_text(&parsed.headers));
    sink.newline();
    sink.push(&body);
    let text = sink.finish();
    if text.trim().is_empty() {
        record(State::Empty, "", None)
    } else {
        record(State::Text, "", Some(text))
    }
}

/// Index one attachment's words. The bytes live inside the backup, so they
/// are copied to a private temp file and read by the same sandboxed extractor
/// (or OCR) as any other file on the drive.
fn read_attachment(
    root: &Path,
    file: &Pending,
    tree: &container::Container,
    inner: &str,
    entry: &container::VirtualEntry,
) -> ReadRecord {
    let record = |state: State, detail: &str, text: Option<String>| ReadRecord {
        state,
        detail: detail.to_string(),
        text,
    };
    let Some(format) = formats::format_for(&entry.name) else {
        return record(State::Skipped, "not a kind Luna reads", None);
    };
    // "Read text in attachments" also covers the OCR of a picture attached
    // to mail; the switch lives on the backup, not on a folder marker.
    if format == Format::Image
        && crate::photos::excluded_from(root, &file.rel(), crate::photos::IndexPart::Ocr)
    {
        return record(State::Skipped, "not read for text", None);
    }
    if entry.size > format.max_input_bytes() {
        return record(State::TooBig, "", None);
    }
    let bytes = match tree.read(inner) {
        Ok(bytes) => bytes,
        Err(crate::mailbak::errors::MailbakError::OverBudget) => {
            return record(State::Deferred, "read budget", None);
        }
        Err(e) => return record(State::Failed, &format!("open: {e}"), None),
    };
    let outcome = match extract_bytes(&bytes, format, &entry.name) {
        Ok(outcome) => outcome,
        Err(e) => return record(State::Failed, &format!("open: {e}"), None),
    };
    match outcome {
        Outcome::Text(text) if text.trim().is_empty() => record(State::Empty, "", None),
        Outcome::Text(text) => record(State::Text, "", Some(text)),
        Outcome::Protected => record(State::Protected, "", None),
        Outcome::TooBig => record(State::TooBig, "", None),
        Outcome::Unavailable => record(State::Unavailable, "", None),
        Outcome::Failed(why) => {
            tracing::debug!(path = %file.rel(), why, "could not read attachment contents");
            record(State::Failed, &why, None)
        }
    }
}

/// Run the extractor for `format` on bytes that are not a file on the drive.
/// The private temp file keeps the attachment's extension, so tools that pick
/// a decoder by suffix still find theirs.
fn extract_bytes(bytes: &[u8], format: Format, name: &str) -> std::io::Result<Outcome> {
    let dir = tempfile::Builder::new().prefix("luna-mail-").tempdir()?;
    let path = dir.path().join(temp_name(name));
    std::fs::write(&path, bytes)?;
    Ok(worker::extract_file(&path, format, bytes.len() as u64))
}

/// A safe temp file name: a fixed stem and the attachment's extension, with
/// anything that is not a letter or digit dropped.
fn temp_name(name: &str) -> String {
    let ext: String = name
        .rsplit_once('.')
        .map(|(_, ext)| ext)
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(12)
        .collect::<String>()
        .to_ascii_lowercase();
    if ext.is_empty() {
        "attachment".to_string()
    } else {
        format!("attachment.{ext}")
    }
}

/// The header lines a search should find a message by: who sent it, to whom,
/// and its subject. Without them a search for a person or a subject would miss
/// the mail whose body never repeats them.
fn header_text(headers: &mail::ParsedHeaders) -> String {
    let mut out = String::new();
    header_line(&mut out, "Subject", headers.subject.clone());
    header_line(
        &mut out,
        "From",
        contact(&headers.from_name, &headers.from_addr),
    );
    header_line(&mut out, "To", contacts(&headers.to));
    header_line(&mut out, "Cc", contacts(&headers.cc));
    out
}

fn header_line(out: &mut String, label: &str, value: String) {
    let value = value.trim();
    if value.is_empty() {
        return;
    }
    out.push_str(label);
    out.push_str(": ");
    out.push_str(value);
    out.push('\n');
}

fn contact(name: &str, addr: &str) -> String {
    match (name.trim(), addr.trim()) {
        ("", addr) => addr.to_string(),
        (name, "") => name.to_string(),
        (name, addr) => format!("{name} <{addr}>"),
    }
}

fn contacts(list: &[mail::Contact]) -> String {
    list.iter()
        .map(contact_line)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}

fn contact_line(person: &mail::Contact) -> String {
    contact(&person.name, &person.addr)
}

/// Camera photos are mostly people and places, and OCR on each one would
/// keep a small box busy for days. Screenshots and scans (PNG, TIFF, or no
/// camera in their EXIF) are read straight away; a camera photo waits until
/// photo search has looked at it and says it shows a document. Returns why
/// a photo waits, or `None` to read it now.
fn ocr_wait(conn: &Connection, rel: &str, name: &str) -> Option<&'static str> {
    ocr_wait_with(conn, rel, name, super::photos::gate_unavailable())
}

/// [`ocr_wait`], told whether photo search can never judge photos (not
/// installed, too little memory): then a camera photo is read like any
/// other image instead of waiting forever.
fn ocr_wait_with(
    conn: &Connection,
    rel: &str,
    name: &str,
    gate_unavailable: bool,
) -> Option<&'static str> {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase());
    if matches!(
        ext.as_deref(),
        Some("png" | "apng" | "gif" | "tif" | "tiff" | "bmp" | "webp")
    ) {
        return None;
    }
    let camera: Option<String> = conn
        .query_row(
            "SELECT camera_make FROM photos WHERE path = ?1",
            params![rel],
            |r| r.get(0),
        )
        .ok();
    match camera {
        // Photos hasn't looked at it yet; ask again once it has.
        None => Some("photos"),
        Some(make) if make.trim().is_empty() => None,
        Some(_) => match super::photos::shows_document(conn, rel) {
            Some(true) => None,
            Some(false) => Some("not a document"),
            None if gate_unavailable => None,
            None => Some("photo search"),
        },
    }
}

/// Photos that waited for Photos (or for photo search) get another
/// look once that has caught up.
/// Make entries stopped at the per-pass read budget pending again. Called
/// once per pass, before the containers are opened.
fn requeue_budget_deferred(conn: &Connection, drive_id: &str) -> anyhow::Result<()> {
    conn.execute(
        "UPDATE content_docs SET version = 0
         WHERE drive_id = ?1 AND state = 'deferred' AND detail = 'read budget'",
        params![drive_id],
    )?;
    Ok(())
}

fn requeue_photos_deferred(conn: &Connection, drive_id: &str) -> anyhow::Result<()> {
    conn.execute(
        "UPDATE content_docs SET version = 0
         WHERE drive_id = ?1 AND state = 'deferred' AND detail = 'photos'
           AND EXISTS (SELECT 1 FROM photos p
                       WHERE p.path = CASE WHEN content_docs.parent = '' THEN content_docs.name
                                      ELSE content_docs.parent || '/' || content_docs.name END)",
        params![drive_id],
    )?;
    super::photos::requeue_ocr_deferred(conn, drive_id)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_drive(dir: &Path) -> PathBuf {
        let root = dir.join("drive");
        std::fs::create_dir_all(&root).unwrap();
        let marker = luna_core::marker::Marker::new("d1", "D");
        crate::drives::drive_db::create(
            &root,
            &marker,
            &luna_core::marker::pick_prefix(&root).unwrap(),
        )
        .unwrap();
        root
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

    fn content_names(root: &Path, q: &str) -> Vec<String> {
        let conn = crate::drives::drive_db::open(root).unwrap();
        let expr =
            super::super::query::fts_expr(&crate::files::search_rank::Query::new(q)).unwrap();
        super::super::query::candidates(
            &conn,
            "d1",
            &expr,
            crate::files::search::KindFilter::All,
            50,
        )
        .unwrap()
        .into_iter()
        .map(|h| h.hit.name)
        .collect()
    }

    // Mail in an email backup.

    /// A multipart message with a quoted reply and a signature (both must be
    /// left out of the index) and one text attachment.
    const MAIL: &str = concat!(
        "From: Maria Chen <maria@chenbuilds.example>\r\n",
        "To: Sam <sam@example.com>\r\n",
        "Subject: Kitchen quote and timeline\r\n",
        "Date: Thu, 27 Nov 2025 09:30:00 +0000\r\n",
        "Message-ID: <quote-1@chenbuilds.example>\r\n",
        "MIME-Version: 1.0\r\n",
        "Content-Type: multipart/mixed; boundary=\"q\"\r\n",
        "\r\n",
        "--q\r\n",
        "Content-Type: text/plain; charset=utf-8\r\n",
        "\r\n",
        "Thanks for the call. The boiler repair is booked.\r\n",
        "\r\n",
        "On Thu, 27 Nov 2025, Sam wrote:\r\n",
        "> Can you send the quote?\r\n",
        "\r\n",
        "--\r\n",
        "Sent from my phone\r\n",
        "--q\r\n",
        "Content-Type: text/plain; charset=utf-8\r\n",
        "Content-Disposition: attachment; filename=\"invoice.txt\"\r\n",
        "\r\n",
        "Invoice 204: boiler parts\r\n",
        "--q--\r\n",
    );

    const MAIL_DATE: i64 = 1_764_229_000;

    /// A backup holding the same message in Inbox and Archive, each with its
    /// attachment. Returns the two message ids.
    fn write_mail_backup(root: &Path) -> (i64, i64) {
        use crate::mailbak::store::{NewAttachment, NewEvent, NewMessage, Person, Store};

        let mut store = Store::open(&root.join("Fastmail.lunamailbak")).unwrap();
        let inbox = store.upsert_folder("Inbox", "inbox", 1).unwrap();
        let archive = store.upsert_folder("Archive", "archive", 1).unwrap();
        let parsed = mail::parse(MAIL.as_bytes());
        let people = |list: &[mail::Contact]| -> Vec<Person> {
            list.iter()
                .map(|c| Person {
                    name: c.name.clone(),
                    addr: c.addr.clone(),
                })
                .collect()
        };
        let mut ids = Vec::new();
        for (folder, uid) in [(inbox, 1), (archive, 2)] {
            let message = NewMessage {
                folder_id: folder,
                uid,
                message_id: parsed.headers.message_id.clone(),
                thread_key: parsed.thread_key.clone(),
                date: MAIL_DATE,
                from_name: parsed.headers.from_name.clone(),
                from_addr: parsed.headers.from_addr.clone(),
                to: people(&parsed.headers.to),
                cc: people(&parsed.headers.cc),
                subject: parsed.headers.subject.clone(),
                snippet: mail::snippet(&parsed),
                flags: 0,
                size: MAIL.len() as i64,
                has_attachments: true,
                list_id: String::new(),
                list_unsubscribe: String::new(),
                raw_zstd: mail::compress(MAIL.as_bytes()),
                attachments: parsed
                    .attachments
                    .iter()
                    .map(|a| NewAttachment {
                        part_path: a.part_path.clone(),
                        name: a.name.clone(),
                        mime: a.mime.clone(),
                        size: a.size,
                        blake3: a.blake3.clone(),
                        inline: a.inline,
                    })
                    .collect(),
                events: Vec::<NewEvent>::new(),
            };
            ids.push(store.insert_message(&message).unwrap().unwrap());
        }
        (ids[0], ids[1])
    }

    fn mail_pending(parent: &str, name: &str, size: i64) -> Pending {
        Pending {
            parent: parent.to_string(),
            name: name.to_string(),
            size,
            modified: MAIL_DATE,
        }
    }

    /// The saved state and indexed body of one path.
    fn content_row(conn: &Connection, parent: &str, name: &str) -> (String, String) {
        conn.query_row(
            "SELECT c.state, COALESCE((SELECT body FROM content_fts WHERE rowid = c.id), '')
               FROM content_docs c
              WHERE c.drive_id = 'd1' AND c.parent = ?1 AND c.name = ?2",
            params![parent, name],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap()
    }

    #[test]
    fn a_mail_message_is_indexed_by_its_subject_people_and_clean_body() {
        let dir = tempfile::tempdir().unwrap();
        let root = make_drive(dir.path());
        let (inbox_id, _) = write_mail_backup(&root);
        let conn = crate::drives::drive_db::open(&root).unwrap();
        let mut containers = Containers::default();
        let file = mail_pending(
            "Fastmail.lunamailbak/Inbox",
            &inbox_id.to_string(),
            MAIL.len() as i64,
        );
        read_one(&conn, "d1", &root, &file, &mut containers).unwrap();

        let (state, body) = content_row(&conn, &file.parent, &file.name);
        assert_eq!(state, "text");
        assert!(body.contains("Kitchen quote and timeline"), "{body}");
        assert!(body.contains("maria@chenbuilds.example"), "{body}");
        assert!(body.contains("The boiler repair is booked"), "{body}");
        assert!(
            !body.contains("Can you send the quote"),
            "quoted history must not be indexed: {body}"
        );
        assert!(
            !body.contains("Sent from my phone"),
            "the signature must not be indexed: {body}"
        );
    }

    #[test]
    fn a_mail_attachment_is_read_like_any_other_file() {
        let dir = tempfile::tempdir().unwrap();
        let root = make_drive(dir.path());
        let (inbox_id, _) = write_mail_backup(&root);
        let parsed = mail::parse(MAIL.as_bytes());
        let attachment = parsed
            .attachments
            .iter()
            .find(|a| a.name == "invoice.txt")
            .expect("the text attachment");
        let parent = format!("Fastmail.lunamailbak/Inbox/{inbox_id}");
        let file = mail_pending(&parent, "invoice.txt", attachment.size);

        let conn = crate::drives::drive_db::open(&root).unwrap();
        let mut containers = Containers::default();
        read_one(&conn, "d1", &root, &file, &mut containers).unwrap();

        let (state, body) = content_row(&conn, &file.parent, &file.name);
        assert_eq!(state, "text");
        assert!(body.contains("Invoice 204: boiler parts"), "{body}");
    }

    #[test]
    fn the_same_message_in_two_folders_is_read_once_per_thread() {
        let dir = tempfile::tempdir().unwrap();
        let root = make_drive(dir.path());
        let (inbox_id, archive_id) = write_mail_backup(&root);
        let conn = crate::drives::drive_db::open(&root).unwrap();
        let mut containers = Containers::default();

        let inbox = mail_pending(
            "Fastmail.lunamailbak/Inbox",
            &inbox_id.to_string(),
            MAIL.len() as i64,
        );
        read_one(&conn, "d1", &root, &inbox, &mut containers).unwrap();
        let archive = mail_pending(
            "Fastmail.lunamailbak/Archive",
            &archive_id.to_string(),
            MAIL.len() as i64,
        );
        read_one(&conn, "d1", &root, &archive, &mut containers).unwrap();

        let (state, body) = content_row(&conn, &archive.parent, &archive.name);
        assert_eq!(state, "empty");
        assert!(
            body.is_empty(),
            "the copy must not repeat the thread's words"
        );
    }

    #[test]
    fn the_backup_file_itself_is_not_read_as_text() {
        let dir = tempfile::tempdir().unwrap();
        let root = make_drive(dir.path());
        write_mail_backup(&root);
        let size = std::fs::metadata(root.join("Fastmail.lunamailbak"))
            .unwrap()
            .len() as i64;
        let file = mail_pending("", "Fastmail.lunamailbak", size);
        let conn = crate::drives::drive_db::open(&root).unwrap();
        let mut containers = Containers::default();

        read_one(&conn, "d1", &root, &file, &mut containers).unwrap();

        let (state, body) = content_row(&conn, "", &file.name);
        assert_eq!(state, "skipped");
        assert!(body.is_empty());
    }

    #[test]
    fn a_folder_marked_noindex_is_not_read() {
        let dir = tempfile::tempdir().unwrap();
        let root = make_drive(dir.path());
        std::fs::create_dir_all(root.join("secret")).unwrap();
        std::fs::write(root.join("secret/plans.txt"), "the trip is in May").unwrap();
        std::fs::write(root.join("secret/.noindex"), b"").unwrap();
        let size = std::fs::metadata(root.join("secret/plans.txt"))
            .unwrap()
            .len() as i64;
        let file = Pending {
            parent: "secret".into(),
            name: "plans.txt".into(),
            size,
            modified: 1,
        };
        let conn = crate::drives::drive_db::open(&root).unwrap();
        let mut containers = Containers::default();

        read_one(&conn, "d1", &root, &file, &mut containers).unwrap();

        let (state, body) = content_row(&conn, &file.parent, &file.name);
        assert_eq!(state, "skipped");
        assert!(body.is_empty());
    }

    #[test]
    fn a_backup_with_search_off_is_not_read() {
        let dir = tempfile::tempdir().unwrap();
        let root = make_drive(dir.path());
        let (inbox_id, _) = write_mail_backup(&root);
        {
            let mut store =
                crate::mailbak::store::Store::open(&root.join("Fastmail.lunamailbak")).unwrap();
            store.set_setting("index_search", "0").unwrap();
        }
        let file = mail_pending(
            "Fastmail.lunamailbak/Inbox",
            &inbox_id.to_string(),
            MAIL.len() as i64,
        );
        let conn = crate::drives::drive_db::open(&root).unwrap();
        let mut containers = Containers::default();

        read_one(&conn, "d1", &root, &file, &mut containers).unwrap();

        let (state, body) = content_row(&conn, &file.parent, &file.name);
        assert_eq!(state, "skipped");
        assert!(body.is_empty());
    }

    #[test]
    fn an_excluded_folder_drops_its_words_and_gets_them_back() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let conn = store::tests::drive_conn(root);
        for (parent, name) in [
            ("Photos", "one.txt"),
            ("Photos/2024", "two.txt"),
            ("Photos-old", "three.txt"),
        ] {
            conn.execute(
                "INSERT INTO content_docs
                   (drive_id, parent, name, size, modified, version, state, detail, updated_at)
                 VALUES ('d1', ?1, ?2, 1, 1, ?3, 'text', '', 0)",
                params![parent, name, super::super::store::EXTRACT_VERSION],
            )
            .unwrap();
            let id = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO content_fts (rowid, body) VALUES (?1, 'words')",
                params![id],
            )
            .unwrap();
        }
        std::fs::create_dir_all(root.join("Photos/2024")).unwrap();
        std::fs::write(root.join("Photos/.noindex"), b"").unwrap();

        sweep_excluded(&conn, "d1", root).unwrap();
        assert_eq!(content_row(&conn, "Photos", "one.txt").0, "skipped");
        assert_eq!(content_row(&conn, "Photos/2024", "two.txt").0, "skipped");
        assert_eq!(
            content_row(&conn, "Photos-old", "three.txt").0,
            "text",
            "a sibling whose name starts with the base keeps its words"
        );
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM content_fts", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 1);

        std::fs::remove_file(root.join("Photos/.noindex")).unwrap();
        sweep_excluded(&conn, "d1", root).unwrap();
        let version: i64 = conn
            .query_row(
                "SELECT version FROM content_docs WHERE parent = 'Photos' AND name = 'one.txt'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(version, 0, "an included folder is read again");
    }

    #[test]
    fn the_memory_guard_goes_ahead_when_there_is_room() {
        let calls = std::cell::Cell::new(0);
        let ok = wait_for_memory_with(
            || {
                calls.set(calls.get() + 1);
                MIN_FREE_BYTES
            },
            Duration::from_secs(3600),
        );
        assert!(ok);
        assert_eq!(
            calls.get(),
            1,
            "it must not pause when memory is already free"
        );
    }

    #[test]
    fn the_memory_guard_gives_up_after_its_retries() {
        let calls = std::cell::Cell::new(0u32);
        let ok = wait_for_memory_with(
            || {
                calls.set(calls.get() + 1);
                MIN_FREE_BYTES - 1
            },
            Duration::from_millis(1),
        );
        assert!(!ok);
        assert_eq!(calls.get(), MEMORY_TRIES);
    }

    #[test]
    fn reads_new_files_after_the_name_scan_and_forgets_deleted_ones() {
        let dir = tempfile::tempdir().unwrap();
        let root = make_drive(dir.path());
        std::fs::create_dir_all(root.join("letters")).unwrap();
        std::fs::write(
            root.join("letters/landlord.txt"),
            "Dear landlord, the boiler is broken.",
        )
        .unwrap();
        std::fs::create_dir_all(root.join(".secret")).unwrap();
        std::fs::write(root.join(".secret/diary.txt"), "boiler thoughts").unwrap();

        let names = crate::files::search_indexer::SearchIndexer::start();
        names.watch_mount("d1", root.clone());
        wait_for("contents", || {
            content_names(&root, "boiler") == ["landlord.txt"]
        });
        wait_for("idle", || !names.content_status().reading);

        std::fs::remove_file(root.join("letters/landlord.txt")).unwrap();
        names.rescan(vec![("d1".into(), root.clone())], false);
        wait_for("forgetting", || content_names(&root, "boiler").is_empty());
    }

    #[test]
    fn a_rewritten_file_is_read_again() {
        let dir = tempfile::tempdir().unwrap();
        let root = make_drive(dir.path());
        std::fs::write(root.join("todo.md"), "paint the fence").unwrap();
        let names = crate::files::search_indexer::SearchIndexer::start();
        names.watch_mount("d1", root.clone());
        wait_for("first read", || {
            content_names(&root, "fence") == ["todo.md"]
        });

        // A different length guarantees the index sees a change even
        // inside one timestamp tick.
        std::fs::write(root.join("todo.md"), "water the garden plants").unwrap();
        names.mark_dirty("d1", "");
        wait_for("second read", || {
            content_names(&root, "garden") == ["todo.md"]
        });
        assert!(content_names(&root, "fence").is_empty());
    }

    #[test]
    fn camera_photos_wait_for_photo_search_unless_it_never_comes() {
        let dir = tempfile::tempdir().unwrap();
        let conn = store::tests::drive_conn(dir.path());
        for (name, make) in [("cam.jpg", "Canon"), ("shot.jpg", "")] {
            conn.execute(
                "INSERT INTO photos (path, name, size, mtime, has_thumb, camera_make) VALUES (?1, ?1, 5, 1, 1, ?2)",
                params![name, make],
            )
            .unwrap();
        }
        // Screenshots (no camera) and PNGs are read at once.
        assert_eq!(ocr_wait_with(&conn, "shot.jpg", "shot.jpg", false), None);
        assert_eq!(ocr_wait_with(&conn, "x.png", "x.png", false), None);
        // A camera photo waits for photo search...
        assert_eq!(
            ocr_wait_with(&conn, "cam.jpg", "cam.jpg", false),
            Some("photo search")
        );
        // ...unless photo search can't run on this box.
        assert_eq!(ocr_wait_with(&conn, "cam.jpg", "cam.jpg", true), None);
        // A judged photo follows the judgement, not the fallback.
        conn.execute(
            "INSERT INTO photo_vecs (path, size, mtime, version, vec, doc) VALUES ('cam.jpg', 5, 1, ?1, NULL, 0.0)",
            params![super::super::photos::PHOTO_VERSION],
        )
        .unwrap();
        assert_eq!(
            ocr_wait_with(&conn, "cam.jpg", "cam.jpg", true),
            Some("not a document")
        );
    }
}

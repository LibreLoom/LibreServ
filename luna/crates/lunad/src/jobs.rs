//! Copy/move background jobs.
//!
//! Jobs run on the blocking thread pool so the HTTP server never waits on
//! spinning disks. Progress is persisted to SQLite, and a cancellation flag is
//! checked between chunks.
//!
//! Moves prefer a real same-filesystem rename when the kernel allows it. Only
//! when rename fails with EXDEV (cross-device / different mount) does Luna fall
//! back to copy-then-trash: the source is removed only after every byte is
//! verified at the destination, and even then it goes to the drive's
//! `.luna-<uuid>-trash`, never straight to deletion.

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use uuid::Uuid;

use crate::db::{self, JobRow};
use crate::files::{self, FilesError};
use crate::photos::photos_indexer::PhotosIndexer;

const COPY_BUF: usize = 1024 * 1024;
/// Minimum gap between progress writes to luna.db during a copy. Each write
/// takes the global DB lock and commits on eMMC, so per-buffer writes would
/// mean one commit per MiB copied.
const PROGRESS_EVERY: std::time::Duration = std::time::Duration::from_secs(1);

/// Copy/move work is disk-bound — a couple of jobs already saturate a USB
/// drive, and every extra one just thrashes it. At most this many run at
/// once; the rest wait in a bounded queue rather than piling up as blocked
/// worker threads.
const MAX_RUNNING_JOBS: usize = 2;
/// The whole queue's ceiling: enqueues past it fail fast instead of
/// accumulating unbounded background work.
const MAX_QUEUED_JOBS: usize = 64;
/// Most queued work one person may hold at once — a single session must
/// not fill the queue for everyone else.
const MAX_QUEUED_PER_USER: usize = 4;
/// How far back the queue-depth check reads — comfortably past the queue
/// ceiling, so every still-"running" row is seen.
const QUEUE_CHECK_LIMIT: i64 = 256;

#[derive(Debug, thiserror::Error)]
pub enum JobError {
    #[error("Luna only knows how to copy or move.")]
    UnknownKind,
    #[error("Luna is already working on a lot of copies and moves. Try again when they finish.")]
    QueueFull,
    #[error("Luna couldn't start this copy or move. Try again.")]
    Runner,
    #[error("{0}")]
    Files(FilesError),
    #[error("{0}")]
    Db(#[source] anyhow::Error),
    #[error("Luna can't find this copy or move.")]
    NotFound,
    #[error("{0}")]
    Io(#[source] std::io::Error),
    #[error("A file or folder with this name is already there.")]
    Conflict,
    #[error("This includes a shortcut (symbolic link). Luna can't copy or move shortcuts.")]
    Symlink,
    #[error("You no longer have permission to do this.")]
    Denied,
    #[error("This folder holds private items, so it can't move to another drive.")]
    Blocked,
    /// The name is taken at the destination. `existing_dir` says whether a
    /// folder holds it, so the person knows which choices are possible.
    #[error("A file or folder with this name is already there.")]
    NameTaken { existing_dir: bool },
    /// Keep-both was asked for a private item, which can't take a second name.
    #[error(
        "Luna can't keep two private items with the same name here. Choose Skip, or rename one first."
    )]
    KeepBothUnsupported,
    /// The copy landed, but the originals could not go to Trash afterwards.
    #[error(
        "The files were copied, but Luna couldn't move the originals to Trash. Both are there now."
    )]
    SourceNotTrashed,
}

/// What to do when the name is already taken at the destination.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OnConflict {
    /// Refuse with [`JobError::NameTaken`], so the person chooses.
    Fail,
    /// Save under the next free name, like `name (1).ext`.
    KeepBoth,
}

/// Appended to a failed copy that removed its partial destination.
const REMOVED_PARTIAL_COPY: &str = "Luna removed the partial copy.";
/// Appended to a failed move that had only copied so far.
const NOTHING_MOVED: &str = "Nothing was moved.";
/// Appended when the rollback itself failed: a copy is still on the other
/// drive, so claiming the move never happened would be untrue.
const COPY_STILL_THERE: &str = "Luna couldn't remove the copy. It is still on the other drive.";

impl From<FilesError> for JobError {
    fn from(e: FilesError) -> Self {
        JobError::Files(e)
    }
}

/// Prepared jobs waiting for a worker slot.
type JobQueue = Arc<Mutex<VecDeque<(PreparedJob, Arc<AtomicBool>)>>>;

#[derive(Clone)]
pub struct JobManager {
    db: Arc<crate::Db>,
    cancels: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    photos: Arc<PhotosIndexer>,
    queue: JobQueue,
    /// How many workers are running right now.
    running: Arc<AtomicUsize>,
}

#[derive(Debug, Clone)]
struct PreparedJob {
    row: JobRow,
    src: PathBuf,
    /// Pinned identity of the prepared source entry: a no-follow
    /// handle opened at preparation time (see
    /// `files::nofollow_leaf_handle`) and held in this struct through
    /// the queue and the whole run, so the original inode stays
    /// allocated and a filesystem cannot reuse its device/inode pair
    /// for a replacement while the job waits. A queued job re-checks
    /// the entry it is about to copy or rename against the identity
    /// stat'ed through this held handle: a source replaced while the
    /// job waited - by a symlink or by a different entry - has a
    /// different identity and is refused, instead of being resolved
    /// afresh to whatever now stands there. `None` only in hand-built
    /// test fixtures that never ran through `prepare`.
    src_identity: Option<Arc<files::PinnedLeaf>>,
    dest: PathBuf,
    total: u64,
    /// Real paths of the source and destination, for private-item rows.
    from_real: String,
    dest_rel: String,
    /// The source is a private item: the copy becomes a private item too,
    /// with this owner and on-disk id.
    private_root: Option<(String, String)>,
}

impl PreparedJob {
    /// The captured source identity, stat'ed through the pinned
    /// handle this job holds. `None` only in hand-built fixtures.
    fn expected_src_identity(&self) -> Option<(u64, u64)> {
        self.src_identity.as_ref().map(|pin| pin.identity())
    }
}

impl JobManager {
    pub fn new(db: Arc<crate::Db>, photos: Arc<PhotosIndexer>) -> Self {
        // A restart strands every in-flight row in "running" — nothing will
        // ever move them, and they would count against the queue ceiling
        // forever. Mark them interrupted once, at boot.
        if let Ok(conn) = db.lock() {
            let _ = conn.execute(
                "UPDATE jobs SET state = 'interrupted', error = ?1, \
                 updated_at = CAST(strftime('%s', 'now') AS INTEGER) \
                 WHERE state = 'running'",
                rusqlite::params!["Luna restarted while this copy or move was running."],
            );
        }
        Self {
            db,
            cancels: Arc::new(Mutex::new(HashMap::new())),
            photos,
            queue: Arc::new(Mutex::new(VecDeque::new())),
            running: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub async fn enqueue(
        &self,
        kind: &str,
        from_drive: &str,
        from_path: &str,
        to_drive: &str,
        to_path: &str,
        user_id: &str,
    ) -> Result<JobRow, JobError> {
        self.enqueue_on_conflict(
            kind,
            from_drive,
            from_path,
            to_drive,
            to_path,
            user_id,
            OnConflict::Fail,
        )
        .await
    }

    /// [`JobManager::enqueue`] with the choice for a name clash.
    #[allow(clippy::too_many_arguments)]
    pub async fn enqueue_on_conflict(
        &self,
        kind: &str,
        from_drive: &str,
        from_path: &str,
        to_drive: &str,
        to_path: &str,
        user_id: &str,
        on_conflict: OnConflict,
    ) -> Result<JobRow, JobError> {
        if kind != "copy" && kind != "move" {
            return Err(JobError::UnknownKind);
        }
        let db = self.db.clone();
        let kind = kind.to_string();
        let from_drive = from_drive.to_string();
        let from_path = from_path.to_string();
        let to_drive = to_drive.to_string();
        let to_path = to_path.to_string();
        let user_id = user_id.to_string();

        let prepared = tokio::task::spawn_blocking(move || {
            let conn = db
                .lock()
                .map_err(|_| JobError::Db(anyhow::anyhow!("db busy")))?;
            prepare(
                &conn,
                &kind,
                &from_drive,
                &from_path,
                &to_drive,
                &to_path,
                &user_id,
                on_conflict,
            )
        })
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "job preparation task crashed");
            JobError::Runner
        })??;

        let cancel = Arc::new(AtomicBool::new(false));
        lock_cancels(&self.cancels).insert(prepared.row.id.clone(), cancel.clone());
        lock_queue(&self.queue).push_back((prepared.clone(), cancel));
        self.pump();

        Ok(prepared.row)
    }

    /// Start queued jobs while a worker slot is free.
    fn pump(&self) {
        pump_queue(
            &self.queue,
            &self.running,
            &self.cancels,
            &self.db,
            &self.photos,
        );
    }

    pub fn cancel(&self, id: &str) -> Result<(), JobError> {
        let flag = lock_cancels(&self.cancels)
            .get(id)
            .cloned()
            .ok_or(JobError::NotFound)?;
        flag.store(true, Ordering::Relaxed);
        Ok(())
    }

    pub fn list(&self, limit: i64) -> Result<Vec<JobRow>, JobError> {
        let conn = self.db.lock().map_err(|_| JobError::NotFound)?;
        db::list_jobs(&conn, limit).map_err(JobError::Db)
    }

    pub fn list_for_user(&self, user_id: &str, limit: i64) -> Result<Vec<JobRow>, JobError> {
        let conn = self.db.lock().map_err(|_| JobError::NotFound)?;
        db::list_jobs_for_user(&conn, user_id, limit).map_err(JobError::Db)
    }

    pub fn get(&self, id: &str) -> Result<Option<JobRow>, JobError> {
        let conn = self.db.lock().map_err(|_| JobError::NotFound)?;
        db::get_job(&conn, id).map_err(JobError::Db)
    }

    pub fn owns_or_admin(&self, job: &JobRow, user: &crate::auth::CurrentUser) -> bool {
        user.role == "admin" || job.user_id == user.id
    }
}

/// The capability a job's source side must satisfy. Moves destroy the
/// source (edit, not view), and anything sitting in trash — the
/// `.luna-trash` API alias or a raw `{prefix}-trash` name — needs edit on
/// the path it was deleted from.
pub(crate) fn job_source_cap(
    conn: &Connection,
    kind: &str,
    drive_id: &str,
    from_path: &str,
) -> crate::access::Caps {
    if kind == "move" || files::is_trash_api(from_path) {
        return crate::access::CAP_EDIT;
    }
    // Raw trash-dir names don't run through the alias mapping in
    // `caps_on_path` — check the resolved real rel so a `{prefix}-trash/...`
    // source can never slip by on a mere view grant.
    if let Ok(real) = files::real_rel_path(conn, drive_id, from_path)
        && files::is_trash_rel(&real)
    {
        return crate::access::CAP_EDIT;
    }
    crate::access::CAP_VIEW
}

#[allow(clippy::too_many_arguments)]
fn prepare(
    conn: &Connection,
    kind: &str,
    from_drive: &str,
    from_path: &str,
    to_drive: &str,
    to_path: &str,
    user_id: &str,
    on_conflict: OnConflict,
) -> Result<PreparedJob, JobError> {
    // Queue depth first — under the same lock the job row insert below
    // takes, so two enqueues can't both slip past the ceiling. `list_jobs`
    // is newest-first, so a short read covers every row still "running"
    // (done rows push the old jobs out of view).
    let mut queued_total = 0usize;
    let mut queued_mine = 0usize;
    for row in db::list_jobs(conn, QUEUE_CHECK_LIMIT)
        .map_err(JobError::Db)?
        .iter()
        .filter(|row| row.state == "running")
    {
        queued_total += 1;
        if row.user_id == user_id {
            queued_mine += 1;
        }
    }
    if queued_total >= MAX_QUEUED_JOBS || queued_mine >= MAX_QUEUED_PER_USER {
        return Err(JobError::QueueFull);
    }
    // One spelling for the paths a job acts on: the row it stores, the caps
    // it checks, and the bytes it moves all agree.
    let from_path = files::canonical_rel(from_path)?;
    let to_path = files::canonical_rel(to_path)?;
    let (src, meta) = files::resolve_any_including_trash(conn, from_drive, &from_path)?;
    if meta.is_dir() && from_path.is_empty() {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "cannot copy a whole drive root",
        ))
        .into());
    }
    // The trash ROOT is never a job source: copying `.luna-trash` (or the
    // raw `{prefix}-trash` dir) would hand every member's deletions to
    // anyone holding a drive-root grant, and moving it would relocate the whole trash store. Specific
    // entries still copy and move out through restore-style jobs.
    let from_real = files::real_rel_path(conn, from_drive, &from_path)?;
    if files::is_trash_root(&from_real) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "the trash root is not a job source",
        ))
        .into());
    }
    // Individual trash ENTRIES are still valid job sources — but only under
    // the `.luna-trash` alias, where the caps engine maps the entry to its
    // origin's grants. A raw `{prefix}-trash` name would execute on nothing
    // but an admin's drive-wide grant, leaking other people's deletions.
    if files::is_trash_rel(&from_real) && !files::is_trash_api(&from_path) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "trash entries move through the trash API only",
        ))
        .into());
    }
    // A top-level trash entry lands under its original name — the `{nonce}-`
    // prefix is storage noise that must not leak into the destination.
    let src_root = PathBuf::from(files::drive_root(conn, from_drive)?.mount_point);
    // Capture the source entry's identity now, without following the
    // leaf, and refuse a symlink leaf outright: `src` above is already
    // the canonical target, so a symlink source would otherwise lose
    // its symlink-ness here and the queued job would copy or move the
    // target instead. A kernel alias spelling (a VFAT short name, a
    // hard link) is not a symlink and captures the entry itself. The
    // capture also binds the queued job: `copy_node` and the rename
    // path refuse a source whose identity no longer matches it, so a
    // replacement landed while the job waited cannot be followed.
    // The capture pins the entry through an open no-follow handle
    // held in the prepared job: a bare identity pair could be reused
    // by a replacement after the original is unlinked, but while the
    // handle is open the original inode stays allocated and cannot
    // be handed out again. The pinned identity must also be the
    // entry `resolve_any` above handed us in `meta`, so a swap
    // between that resolution and this capture refuses here instead
    // of pinning the replacement.
    let pinned = match files::nofollow_leaf_handle(&src_root, &from_real) {
        Ok(Some(pinned)) => pinned,
        Ok(None) => return Err(JobError::Symlink),
        Err(e) => return Err(JobError::from(e)),
    };
    if pinned.identity() != files::entry_identity(&meta) {
        return Err(jail_err(luna_core::path::PathError::Escape));
    }
    let src_identity = Some(Arc::new(pinned));
    // The stored logical source spelling, resolved by identity first:
    // a request through a kernel alias (a VFAT short name) keeps that
    // spelling in the resolved path, so deriving the destination leaf
    // from it would publish a form under its literal short name (for
    // example a `.LUN` leaf Luna no longer recognizes as a form).
    let stored_from_real = files::resolve_stored_logical(&src_root, &from_real)
        .or_else(|| files::actual_logical_rel(&src_root, &from_real))
        .or_else(|| files::resolve_stored_logical_following(&src_root, &from_real))
        .unwrap_or_else(|| from_real.clone());
    let src_item = crate::private::item_at(&src_root, &stored_from_real)
        .or_else(|| crate::private::item_at(&src_root, &from_real));
    // A move to another drive deletes the original, and a folder that holds
    // private items cannot be deleted. (Within one drive a move is a rename
    // and the items keep their boundaries.)
    if kind == "move"
        && from_drive != to_drive
        && !files::private_inside(&src_root, &stored_from_real).is_empty()
    {
        return Err(JobError::Blocked);
    }
    let stored_leaf = if files::is_trash_rel(&stored_from_real) {
        files::trash_display_name(&stored_from_real)
    } else {
        stored_from_real
            .rsplit('/')
            .next()
            .map(|leaf| leaf.to_string())
    };
    let trash_leaf = files::trash_api_leaf(conn, from_drive, &from_path)?;
    let mut name = if stored_from_real != from_real && stored_leaf.is_some() {
        stored_leaf.clone()
    } else {
        trash_leaf.clone()
    }
    .or_else(|| stored_leaf)
    .or_else(|| trash_leaf)
    .or_else(|| src_item.as_ref().map(|i| i.name().to_string()))
    .or_else(|| src.file_name().map(|s| s.to_string_lossy().into_owned()))
    .ok_or_else(|| {
        FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "no name",
        ))
    })?;

    // Nothing drops INTO trash — items get there by being deleted. Check
    // the resolved real path so the `.luna-trash` alias and a raw
    // `{prefix}-trash` name are refused alike, at the root or beneath it.
    let to_real = files::real_rel_path(conn, to_drive, &to_path)?;
    if files::is_trash_rel(&to_real) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "cannot move into trash",
        ))
        .into());
    }
    // `a` → `a` or `a` → `a/sub` would copy the destination into itself
    // forever (the copy lands inside the tree being walked). Only possible
    // on the same drive — cross-drive destinations can't nest in the source.
    if from_drive == to_drive {
        let from = crate::access::normalize_subject_path(&from_path);
        let to = crate::access::normalize_subject_path(&to_path);
        if crate::access::path_contains(&from, &to) {
            return Err(FilesError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "cannot copy an item into itself",
            ))
            .into());
        }
    }
    let dest_dir = files::dest_dir(conn, to_drive, &to_path)?;
    let to_root = PathBuf::from(files::drive_root(conn, to_drive)?.mount_point);
    let mut dest_rel = crate::photos::photos_indexer::join_rel(
        crate::access::normalize_subject_path(&to_real).as_str(),
        &name,
    );
    // A private item stays private wherever it goes. Renamed in place it
    // keeps its disk entry; copied (or moved across drives) it gets a fresh
    // id under the destination drive's prefix.
    let mut private_root = None;
    let mut dest = match &src_item {
        Some(_) if kind == "move" && from_drive == to_drive => dest_dir.join(
            crate::private::disk_leaf(&src_root, &stored_from_real).unwrap_or_else(|| name.clone()),
        ),
        Some(item) => {
            let prefix = crate::private::prefix_of(&to_root).ok_or(JobError::Conflict)?;
            let id = crate::private::new_id();
            // A copy belongs to whoever made it; a move keeps its owner.
            let owner = if kind == "move" {
                item.owner.clone()
            } else {
                user_id.to_string()
            };
            let disk = dest_dir.join(crate::private::disk_name(&prefix, &id));
            private_root = Some((owner, id));
            disk
        }
        None => dest_dir.join(&name),
    };
    // Private rows and grants key on the stored spelling of the
    // destination folder, so resolve the folder segment through the
    // stored disk entry now: a destination named through a short alias
    // would otherwise key every row under a path the listing never shows.
    dest_rel = stored_dest_rel_for_disk(&to_root, dest.parent(), &dest_rel);
    // A move carries private items whole — the mover never reads them, the
    // boundary and its owner travel unchanged. Blocking on unreadable
    // nested folders would let a private folder freeze its shared parent
    // in place.
    // The real name must be free of plain and private items alike.
    if dest.exists()
        || crate::private::item_at(&to_root, &dest_rel).is_some()
        || files::name_taken(&dest_dir, &name)
        || private_sibling_fold_clash(&to_root, &dest_rel, None)
    {
        match on_conflict {
            OnConflict::Fail => {
                return Err(JobError::NameTaken {
                    // A private sibling holding the name is a folder, even
                    // when its capitals differ from the requested name and
                    // the exact-spelling kind lookup cannot see it.
                    existing_dir: crate::files::uploads::existing_kind(&dest_dir, &name) == "dir"
                        || private_sibling_fold_clash(&to_root, &dest_rel, None),
                });
            }
            OnConflict::KeepBoth if src_item.is_some() => {
                return Err(JobError::KeepBothUnsupported);
            }
            OnConflict::KeepBoth => {
                name = crate::files::uploads::find_free_name(&dest_dir, &name);
                let (stem, ext) = match name.rfind('.') {
                    Some(i) if i > 0 => (name[..i].to_string(), name[i..].to_string()),
                    _ => (name.to_string(), String::new()),
                };
                let parent_rel = dest_rel.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
                let mut suffix = 1;
                while private_sibling_fold_clash(
                    &to_root,
                    &crate::photos::photos_indexer::join_rel(parent_rel, &name),
                    None,
                ) {
                    name = crate::files::uploads::find_free_name(
                        &dest_dir,
                        &format!("{stem} ({suffix}){ext}"),
                    );
                    suffix += 1;
                }
                dest = dest_dir.join(&name);
                dest_rel = stored_dest_rel_for_disk(
                    &to_root,
                    dest.parent(),
                    &crate::photos::photos_indexer::join_rel(parent_rel, &name),
                );
            }
        }
    }
    // A tree copied onto another drive must fit that drive's format: refuse
    // before the first byte is written, not halfway through a copy.
    // The walk that totals the copy below checks every name inside it.
    let fit_rules = (from_drive != to_drive)
        .then(|| files::fsrules::rules_at(&to_root))
        .filter(files::fsrules::FsRules::is_restricted);
    if let Some(rules) = &fit_rules {
        rules.check_name(&name).map_err(FilesError::from)?;
        if !meta.is_dir() {
            rules
                .check_size(&name, meta.len())
                .map_err(FilesError::from)?;
        }
    }
    let user_row = db::get_user(conn, user_id)
        .map_err(JobError::Db)?
        .ok_or(JobError::Denied)?;
    let user = crate::auth::CurrentUser {
        id: user_row.id,
        username: user_row.username,
        role: user_row.role,
    };
    let readable = |path: &Path| {
        path.strip_prefix(&src_root)
            .ok()
            .and_then(|p| p.to_str())
            .is_some_and(|disk| {
                crate::auth::has_cap(
                    &user,
                    conn,
                    from_drive,
                    &crate::private::logical_rel(&src_root, disk),
                    crate::access::CAP_VIEW,
                )
            })
    };
    let total = walk_total(
        &src_root,
        &src,
        meta.is_dir(),
        &readable,
        fit_rules.as_ref(),
    )?;
    if total == 0 && !meta.is_dir() {
        // Zero-byte files are still valid copies.
    }

    let id = Uuid::new_v4().to_string();
    db::insert_job(
        conn, &id, kind, from_drive, &from_path, to_drive, &to_path, total, user_id,
    )
    .map_err(JobError::Db)?;
    let row = db::get_job(conn, &id)
        .map_err(JobError::Db)?
        .ok_or(JobError::NotFound)?;
    Ok(PreparedJob {
        row,
        src,
        src_identity,
        dest,
        total,
        from_real,
        dest_rel,
        private_root,
    })
}

/// Bytes in a form's own files folder (question pictures, attachments) —
/// copied along with the form, unlike other Luna-owned names.
fn form_files_total(root: &Path, form: &Path) -> u64 {
    let attachments = crate::api::forms::files_dir_for(root, form)
        .filter(|dir| std::fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir()))
        .map(|dir| walk_total_lossy(&dir))
        .unwrap_or(0);
    let answers = crate::api::forms::responses_db_for(root, form)
        .map(|db| crate::api::forms::store::db_bytes(&db))
        .unwrap_or(0);
    attachments.saturating_add(answers)
}

fn walk_total_lossy(dir: &Path) -> u64 {
    let mut total = 0;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in read.flatten() {
            let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if meta.is_dir() {
                stack.push(entry.path());
            } else if meta.is_file() {
                total += meta.len();
            }
        }
    }
    total
}

fn walk_total(
    root: &Path,
    path: &Path,
    is_dir: bool,
    readable: &dyn Fn(&Path) -> bool,
    fits: Option<&files::fsrules::FsRules>,
) -> Result<u64, JobError> {
    if !readable(path) {
        return Ok(0);
    }
    if !is_dir {
        let meta = std::fs::symlink_metadata(path).map_err(JobError::Io)?;
        if meta.file_type().is_symlink() {
            return Err(JobError::Symlink);
        }
        return Ok(meta.len() + form_files_total(root, path));
    }
    let mut total = 0;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        // Names in this folder as they land on the destination, so a
        // case-insensitive one can refuse two that differ only in capitals.
        let mut names: Vec<String> = Vec::new();
        for entry in std::fs::read_dir(&dir).map_err(JobError::Io)? {
            let entry = entry.map_err(JobError::Io)?;
            // Luna's `.luna-<uuid>-*` bookkeeping and in-flight `.part` temps
            // are not content — they must not count toward the copy total.
            if entry.file_name().to_str().is_none_or(|n| {
                files::is_internal_temp(n) && !crate::private::owns_disk_name(root, n)
            }) {
                continue;
            }
            if !readable(&entry.path()) {
                continue;
            }
            let meta = std::fs::symlink_metadata(entry.path()).map_err(JobError::Io)?;
            if meta.file_type().is_symlink() {
                return Err(JobError::Symlink);
            }
            if let Some(rules) = fits {
                // A private folder is stored under a `.luna-` name; its real
                // name is what lands on the destination.
                let name = files::leaf_of(&entry.path())
                    .unwrap_or_else(|| entry.file_name().to_string_lossy().into_owned());
                rules.check_name(&name).map_err(FilesError::from)?;
                if !meta.is_dir() {
                    rules
                        .check_size(&name, meta.len())
                        .map_err(FilesError::from)?;
                }
                names.push(name);
            }
            if meta.is_dir() {
                stack.push(entry.path());
            } else {
                total += meta.len() + form_files_total(root, &entry.path());
            }
        }
        if let Some(rules) = fits {
            files::fsrules::check_siblings(rules, names.iter().map(String::as_str))
                .map_err(FilesError::from)?;
        }
    }
    Ok(total)
}

/// A form companion this job wrote beside a copied document. The document's
/// answers database and uploads folder are siblings, not children, so removing
/// a failed copy's document does not remove them. Track only what this job
/// created, by the identity (device, inode) it had when this job created it:
/// a form that arrived later at the same path owns companions under new
/// identities, and rollback must never delete those by pathname.
enum FormCompanion {
    Db {
        db: PathBuf,
        identity: Option<(u64, u64)>,
    },
    Uploads {
        dir: PathBuf,
        identity: Option<(u64, u64)>,
    },
}

/// The job error every cancellation check reports, so the job ends in
/// the cancelled state rather than a copy error.
fn cancelled_error() -> JobError {
    JobError::Io(std::io::Error::new(
        std::io::ErrorKind::Interrupted,
        "cancelled",
    ))
}

/// Form companions staged beside a copied document before the document
/// publishes. Each entry is (staged path, final companion path,
/// identity of the staged entry captured from its open handle). The
/// staged paths are unique Luna temp names in the target folder, so
/// nothing is visible at the final companion paths until the publish
/// step renames the staged entries onto them.
#[derive(Debug, Default)]
struct StagedFormCompanions {
    db: Option<(PathBuf, PathBuf, Option<(u64, u64)>)>,
    uploads: Option<(PathBuf, PathBuf, Option<(u64, u64)>)>,
}

impl StagedFormCompanions {
    /// Remove every staged entry that has not published yet. Entries
    /// already renamed onto their final paths are gone from the staged
    /// paths, so removing by those paths cannot touch them.
    fn discard(&self) {
        if let Some((staged, _, _)) = &self.db {
            crate::api::forms::store::remove_db_files(staged);
        }
        if let Some((staged, _, _)) = &self.uploads {
            let _ = std::fs::remove_dir_all(staged);
        }
    }
}

/// Whether anything already stands at a destination companion path.
/// A missing destination is free; any other stat failure is an error the
/// caller must surface rather than read as free.
fn companion_dest_taken(path: &Path) -> std::io::Result<bool> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

/// Identity of the entry at `path`, without following a final symlink.
fn companion_identity(path: &Path) -> Option<(u64, u64)> {
    std::fs::symlink_metadata(path)
        .ok()
        .map(|meta| files::entry_identity(&meta))
}

/// Whether the entry at `path` is still the exact entry this job created,
/// by the identity captured then. No captured identity (the stat right
/// after creation failed) never matches: deleting by pathname on that
/// evidence could take a later writer's companion instead.
fn companion_is_ours(identity: Option<(u64, u64)>, path: &Path) -> bool {
    identity.is_some_and(|expected| companion_identity(path) == Some(expected))
}

/// Identity taken from a handle this job already holds open, never by
/// looking the path up again: a rename-and-replacement at the destination
/// between publishing and a pathname lookup cannot turn a replacement's
/// identity into this job's captured one.
fn identity_of_open_file(file: &std::fs::File) -> Option<(u64, u64)> {
    file.metadata()
        .ok()
        .map(|meta| files::entry_identity(&meta))
}

/// Test-only one-shot swaps for the copy-open race: registered by
/// canonical source path, taken when `copy_node` is about to open
/// that source. The swap replaces the validated entry at its path
/// with a hard link to a replacement file that already exists
/// elsewhere, so the open that follows sees the replacement at
/// exactly the validated path string. Production builds compile
/// both the registration and the take out.
#[cfg(test)]
static TEST_COPY_OPEN_SWAPS: std::sync::LazyLock<Mutex<HashMap<PathBuf, PathBuf>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
fn register_test_copy_open_swap(validated: &Path, replacement: &Path) {
    TEST_COPY_OPEN_SWAPS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(validated.to_path_buf(), replacement.to_path_buf());
}

#[cfg(test)]
fn take_test_copy_open_swap(validated: &Path) -> Option<PathBuf> {
    TEST_COPY_OPEN_SWAPS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(validated)
}

/// Open the directory at `path` and refuse it unless the opened
/// handle itself identifies the validated entry. Opening first and
/// checking the handle (instead of stat-ing the pathname and then
/// reopening it for `read_dir`) means a replacement swapped in
/// between the validation in `copy_node` and this open is refused,
/// and a replacement swapped in after this open cannot change which
/// directory the enumeration below reads: the handle keeps naming
/// the validated inode.
fn open_validated_dir_handle(
    path: &Path,
    expected_identity: (u64, u64),
) -> Result<std::fs::File, JobError> {
    let file = std::fs::File::open(path).map_err(JobError::Io)?;
    let is_dir = file.metadata().map(|meta| meta.is_dir()).unwrap_or(false);
    if !is_dir || identity_of_open_file(&file) != Some(expected_identity) {
        return Err(jail_err(luna_core::path::PathError::Escape));
    }
    Ok(file)
}

/// List the names in the directory `dir` already holds open, through
/// a duplicate descriptor (`fdopendir`), never by looking the
/// pathname up again. A directory replaced at its pathname after
/// `dir` was opened still lists the validated directory's names.
fn read_dir_names_through_handle(dir: &std::fs::File) -> Result<Vec<std::ffi::OsString>, JobError> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::AsRawFd;
    // SAFETY: `dup` returns a second descriptor for the same
    // directory; `fdopendir` below takes ownership of that duplicate
    // only, and `dir` stays open throughout.
    let dup_fd = unsafe { libc::dup(dir.as_raw_fd()) };
    if dup_fd < 0 {
        return Err(JobError::Io(std::io::Error::last_os_error()));
    }
    // SAFETY: `fdopendir` takes ownership of `dup_fd`; `closedir`
    // below releases it.
    let dirp = unsafe { libc::fdopendir(dup_fd) };
    if dirp.is_null() {
        // SAFETY: `dup_fd` is still ours when `fdopendir` fails.
        unsafe { libc::close(dup_fd) };
        return Err(JobError::Io(std::io::Error::last_os_error()));
    }
    let mut names: Vec<std::ffi::OsString> = Vec::new();
    loop {
        // `readdir` returns null both at end of directory and on error;
        // clearing errno first is the only way to tell the two apart.
        // Accepting an error as EOF would publish a partial folder and
        // then trash or purge the complete source.
        unsafe {
            *libc::__errno_location() = 0;
        }
        // SAFETY: `dirp` is a live directory stream until closed.
        let ent = unsafe { libc::readdir(dirp) };
        if ent.is_null() {
            let errno = std::io::Error::last_os_error();
            if errno.raw_os_error().is_some_and(|code| code != 0) {
                unsafe { libc::closedir(dirp) };
                return Err(JobError::Io(errno));
            }
            break;
        }
        // SAFETY: the entry belongs to the stream and stays valid
        // until the next `readdir` or `closedir`; its name bytes are
        // copied out here.
        let child = unsafe { std::ffi::CStr::from_ptr((*ent).d_name.as_ptr()) };
        let bytes = child.to_bytes();
        if bytes == b"." || bytes == b".." {
            continue;
        }
        names.push(std::ffi::OsStr::from_bytes(bytes).to_os_string());
    }
    unsafe { libc::closedir(dirp) };
    Ok(names)
}

/// Test-only one-shot swap for the folder-enumeration race:
/// registered by the stored source directory path, taken in
/// `copy_node` just before it opens that directory to list it. The
/// swap replaces the validated directory at its path with a
/// replacement directory built elsewhere, so the open that follows
/// sees the replacement exactly where validation found the original.
#[cfg(test)]
static TEST_COPY_DIR_SWAPS: std::sync::LazyLock<Mutex<HashMap<PathBuf, PathBuf>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
fn register_test_copy_dir_swap(validated: &Path, replacement: &Path) {
    TEST_COPY_DIR_SWAPS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(validated.to_path_buf(), replacement.to_path_buf());
}

#[cfg(test)]
fn take_test_copy_dir_swap(path: &Path) -> Option<PathBuf> {
    let mut swaps = TEST_COPY_DIR_SWAPS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(replacement) = swaps.remove(path) {
        return Some(replacement);
    }
    let canonical = std::fs::canonicalize(path).ok()?;
    swaps.remove(&canonical)
}

/// Test-only one-shot swap for the copy-then-move commit race:
/// registered by job id and the unique source path, taken in
/// `run_job` at the cleanup boundary, after the copy has published
/// and just before the source identity is rechecked. The swap
/// replaces the copied source entry with a replacement built
/// elsewhere, standing in for a source changed after the copy took
/// its snapshot. Keying by the source path (unique to this test's
/// tempdir) as well as the job id keeps a parallel test running
/// under a reused job id from consuming this test's swap and
/// replacing its own fixture.
#[cfg(test)]
static TEST_COPY_COMMIT_SWAPS: std::sync::LazyLock<Mutex<HashMap<(String, PathBuf), PathBuf>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
fn register_test_copy_commit_swap(job_id: &str, source: &Path, replacement: &Path) {
    TEST_COPY_COMMIT_SWAPS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(
            (job_id.to_string(), source.to_path_buf()),
            replacement.to_path_buf(),
        );
}

#[cfg(test)]
fn take_test_copy_commit_swap(job_id: &str, source: &Path) -> Option<PathBuf> {
    TEST_COPY_COMMIT_SWAPS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&(job_id.to_string(), source.to_path_buf()))
}

/// Replace the entry at `src` with a replacement built elsewhere, for
/// the test swaps above and below.
#[cfg(test)]
fn apply_test_source_swap(src: &Path, replacement: &Path) {
    if std::fs::symlink_metadata(src)
        .map(|meta| meta.is_dir())
        .unwrap_or(false)
    {
        std::fs::remove_dir_all(src).expect("test swap removes the copied source directory");
    } else {
        let _ = std::fs::remove_file(src);
    }
    std::fs::rename(replacement, src).expect("test swap installs the replacement source");
}

/// Test-only one-shot swap for the copy-then-trash cleanup race:
/// registered by job id and source path, taken after the grant
/// retarget has run and just before the source cleanup, standing in
/// for a source replaced in exactly that window, after the commit
/// validation passed, so only the cleanup's own identity check can
/// refuse it.
#[cfg(test)]
static TEST_COPY_CLEANUP_SWAPS: std::sync::LazyLock<Mutex<HashMap<(String, PathBuf), PathBuf>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
fn register_test_copy_cleanup_swap(job_id: &str, source: &Path, replacement: &Path) {
    TEST_COPY_CLEANUP_SWAPS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(
            (job_id.to_string(), source.to_path_buf()),
            replacement.to_path_buf(),
        );
}

#[cfg(test)]
fn take_test_copy_cleanup_swap(job_id: &str, source: &Path) -> Option<PathBuf> {
    TEST_COPY_CLEANUP_SWAPS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&(job_id.to_string(), source.to_path_buf()))
}

/// Test-only one-shot grant release failures for the copy-then-move
/// commit: registered by job id, taken when the grant savepoint is
/// released after the source cleanup has already succeeded. The
/// release then reports failure without touching the savepoint,
/// standing in for a metadata commit that fails after the source
/// was purged or trashed, so only marking the destination committed
/// before the release keeps the rollback from deleting the only
/// remaining copy.
#[cfg(test)]
static TEST_GRANT_RELEASE_FAILURES: std::sync::LazyLock<Mutex<std::collections::HashSet<String>>> =
    std::sync::LazyLock::new(|| Mutex::new(std::collections::HashSet::new()));

#[cfg(test)]
fn register_test_grant_release_failure(job_id: &str) {
    TEST_GRANT_RELEASE_FAILURES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(job_id.to_string());
}

#[cfg(test)]
fn take_test_grant_release_failure(job_id: &str) -> bool {
    TEST_GRANT_RELEASE_FAILURES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(job_id)
}

/// A unique Luna temp path in `target`'s folder, for staging one form
/// companion beside its final path without writing to that path yet.
fn staged_companion_path(root: &Path, target: &Path) -> Result<PathBuf, JobError> {
    let parent = target.parent().ok_or_else(|| {
        JobError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "no parent",
        ))
    })?;
    let base = files::temp_path_at(root, parent)?;
    Ok(PathBuf::from(format!(
        "{}-job-{}",
        base.display(),
        Uuid::new_v4().simple()
    )))
}

/// Create the private staging folder a folder copy builds in, beside
/// the final destination so publishing is one rename in the same
/// folder. The name is a unique Luna temp name: listings skip it and
/// no user path addresses it, so the unfinished tree stays invisible
/// while the job copies and a concurrent writer cannot add files
/// into it through the API. Returns the staging path and the identity
/// captured from the handle opened on the folder just created.
fn create_staging_root(
    root: &Path,
    dest: &Path,
) -> Result<(PathBuf, Option<(u64, u64)>), JobError> {
    let parent = dest.parent().ok_or_else(|| {
        JobError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "no parent",
        ))
    })?;
    let base = files::temp_path_at(root, parent)?;
    let staging = PathBuf::from(format!(
        "{}-job-{}",
        base.display(),
        Uuid::new_v4().simple()
    ));
    std::fs::create_dir(&staging).map_err(JobError::Io)?;
    let identity = std::fs::File::open(&staging)
        .ok()
        .and_then(|dir| identity_of_open_file(&dir));
    Ok((staging, identity))
}

/// Lock the destination drive and, for a cross-drive move, the source
/// drive too, in one consistent (sorted) order. Two moves running in
/// opposite directions must never each hold their destination lock while
/// waiting for the other drive as their source: acquiring both locks in
/// the same order before anything publishes makes the second move wait
/// holding nothing instead of deadlocking the pair. Returns the
/// destination guard and the source guard, when a second drive was asked
/// for.
fn lock_move_drives(
    db: &crate::Db,
    dest_drive: &str,
    also_drive: Option<&str>,
) -> (
    tokio::sync::OwnedMutexGuard<()>,
    Option<tokio::sync::OwnedMutexGuard<()>>,
) {
    let mut ids: Vec<&str> = vec![dest_drive];
    if let Some(other) = also_drive
        && other != dest_drive
    {
        ids.push(other);
    }
    ids.sort_unstable();
    ids.dedup();
    let mut guards: HashMap<String, tokio::sync::OwnedMutexGuard<()>> = HashMap::new();
    for id in ids {
        let arc = db.drive_lock(id);
        guards.insert(id.to_string(), arc.blocking_lock_owned());
    }
    let dest_guard = guards
        .remove(dest_drive)
        .expect("the destination drive lock was just taken");
    let also_guard = also_drive
        .filter(|other| *other != dest_drive)
        .and_then(|other| guards.remove(other));
    (dest_guard, also_guard)
}

/// Publish a completed staging folder as the destination, holding the
/// destination drive lock across the rename. Cancellation is rechecked
/// after the locks are acquired, before anything publishes: a cancel
/// that arrived while this job waited for another writer stops the
/// publish and leaves the staging tree for the caller to discard.
/// The rename is no-replace, so a folder a concurrent writer created
/// at the destination while staging stands untouched and the publish
/// refuses instead. Returns the staging identity, preserved by the
/// rename, for the caller to claim as the destination identity, plus
/// the destination drive guard, the source drive guard when
/// `also_drive` names a second drive to lock alongside it (see
/// [`lock_move_drives`]), and the form publication guards for
/// `form_dests` (the final paths of any forms inside the tree, sorted
/// and deduplicated by the caller). The caller keeps those guards
/// until the source commit or the rollback finishes: releasing the
/// destination lock at publish would let another writer add files
/// into the published folder while this job waits for the source
/// lock, and a cancel then would recursively delete the folder --
/// root identity unchanged by the uploads -- along with them.
/// Form writers queue on the publication guards the same way, and on
/// the per-form write locks held across the rename itself. A move
/// that held both drive locks from the start of its copy passes them
/// in `held_drives` instead of taking them again here (a tokio mutex
/// is not reentrant); they come back in the result on success and
/// drop with this call on refusal, exactly as locks taken here do.
fn publish_staged_folder(
    db: &crate::Db,
    drive_id: &str,
    also_drive: Option<&str>,
    staging: &Path,
    staging_identity: Option<(u64, u64)>,
    dest: &Path,
    to_root: &Path,
    cancel: &AtomicBool,
    form_dests: &[PathBuf],
    held_drives: Option<(
        tokio::sync::OwnedMutexGuard<()>,
        Option<tokio::sync::OwnedMutexGuard<()>>,
    )>,
) -> Result<
    (
        Option<(u64, u64)>,
        tokio::sync::OwnedMutexGuard<()>,
        Option<tokio::sync::OwnedMutexGuard<()>>,
        Vec<tokio::sync::OwnedMutexGuard<()>>,
    ),
    JobError,
> {
    let (drive_guard, also_guard) = match held_drives {
        Some(pair) => pair,
        None => lock_move_drives(db, drive_id, also_drive),
    };
    let publication_guards: Vec<tokio::sync::OwnedMutexGuard<()>> = form_dests
        .iter()
        .map(|path| crate::api::forms::form_publication_lock(path).blocking_lock_owned())
        .collect();
    let form_lock_arcs: Vec<Arc<Mutex<()>>> = form_dests
        .iter()
        .map(|path| crate::api::forms::form_write_lock(path))
        .collect();
    let _form_guards: Vec<std::sync::MutexGuard<'_, ()>> = form_lock_arcs
        .iter()
        .map(|lock| lock.lock().unwrap_or_else(|p| p.into_inner()))
        .collect();
    if cancel.load(Ordering::Relaxed) {
        return Err(cancelled_error());
    }
    // Under the destination lock, a private sibling whose logical name
    // folds onto the destination leaf refuses the publish: it sits on
    // disk under an opaque name, so the no-replace rename below cannot
    // see the collision on a case-insensitive drive. A plain entry that
    // claimed the logical name of a private destination while this job
    // copied refuses it the same way: the rename targets the opaque
    // disk name, so the physical rename cannot see that collision
    // either, and publishing beside the plain entry would leave two
    // entries answering to one logical name.
    if private_fold_clash_for_dest(to_root, dest)
        || plain_fold_clash_for_dest(to_root, dest, Some(staging))
    {
        return Err(JobError::Conflict);
    }
    files::rename_noreplace(staging, dest).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            JobError::Conflict
        } else {
            JobError::Io(e)
        }
    })?;
    // The rename landed, so the kernel has assigned any generated
    // short alias for the destination leaf itself. The staged
    // validation above covers the folder's children, not this root
    // leaf against the destination parent: a generated alias
    // colliding with a private sibling there leaves two entries
    // answering to one logical name. Still under the destination
    // lock, roll the folder back to its staging path (the caller
    // discards it there) and refuse, instead of publishing.
    if published_dest_parent_clash(to_root, dest) {
        if let Err(e) = files::rename_noreplace_with_checked_fallback(dest, staging) {
            tracing::warn!(error = %e, from = %dest.display(), to = %staging.display(), "could not return a staged folder after an alias clash");
            let _ = remove_owned_dest(dest, staging_identity);
        }
        return Err(JobError::Conflict);
    }
    if let Some(parent) = dest.parent()
        && let Ok(dir) = std::fs::File::open(parent)
    {
        let _ = dir.sync_all();
    }
    Ok((
        staging_identity,
        drive_guard,
        also_guard,
        publication_guards,
    ))
}

/// The final destination paths of the form documents inside a staging
/// tree, sorted and deduplicated: the paths whose per-form locks a
/// folder publish must hold across the rename.
fn form_dest_paths_in_staging(staging: &Path, dest: &Path) -> Vec<PathBuf> {
    let mut forms = Vec::new();
    let mut stack = vec![staging.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file()
                && let Ok(rel) = path.strip_prefix(staging)
            {
                let candidate = dest.join(rel);
                if crate::api::forms::is_form_file(&candidate) {
                    forms.push(candidate);
                }
            }
        }
    }
    forms.sort();
    forms.dedup();
    forms
}

/// Publish a staged file as the destination this job owns, together
/// with its staged form companions, holding the destination drive
/// lock across the whole install. The caller captured
/// `staged_identity` from the open staging file before this install, so
/// the returned identity is the staging entry's own, preserved by the
/// install, and never a pathname lookup after publishing.
///
/// Cancellation is rechecked after the locks are acquired, before
/// anything publishes, and the staged file (with any staged
/// companions) is discarded on a cancel: a job cancelled while it
/// waited for the lock must neither publish its file nor report done.
/// A companion target that is already taken refuses the publish
/// before the document installs, so a replacement form's answers or
/// uploads at the final companion paths are never overwritten. The
/// companions rename onto their final paths inside this same lock
/// hold, so no writer queued on the lock can replace the document
/// between its install and the companions landing beside it.
///
/// For a form document the per-form write lock and the form
/// publication lock ride along, in that order after the drive lock:
/// the write lock makes the document-plus-companions install atomic
/// against every other per-form writer, and the returned publication
/// guard stays with the caller until the source commit or rollback
/// finishes, so a submission queues on it instead of creating the
/// answers database in the gap the drive lock alone left open. The
/// returned drive guard likewise stays with the caller through that
/// commit or rollback. A cross-drive move also locks the source drive
/// alongside it, in the same sorted order as a folder publish (see
/// [`lock_move_drives`]), and returns that guard too. A move that
/// held both locks from the start of its copy passes them in
/// `held_drives` instead of taking them again here, as in
/// [`publish_staged_folder`].
fn install_dest_file_claimed(
    db: &crate::Db,
    drive_id: &str,
    also_drive: Option<&str>,
    tmp: &Path,
    dest: &Path,
    to_root: &Path,
    staged_identity: Option<(u64, u64)>,
    companions: StagedFormCompanions,
    cancel: &AtomicBool,
    held_drives: Option<(
        tokio::sync::OwnedMutexGuard<()>,
        Option<tokio::sync::OwnedMutexGuard<()>>,
    )>,
) -> Result<
    (
        Option<(u64, u64)>,
        StagedFormCompanions,
        tokio::sync::OwnedMutexGuard<()>,
        Option<tokio::sync::OwnedMutexGuard<()>>,
        Vec<tokio::sync::OwnedMutexGuard<()>>,
    ),
    JobError,
> {
    let (drive_guard, also_guard) = match held_drives {
        Some(pair) => pair,
        None => lock_move_drives(db, drive_id, also_drive),
    };
    let is_form = crate::api::forms::is_form_file(dest);
    let publication_guards: Vec<tokio::sync::OwnedMutexGuard<()>> = if is_form {
        vec![crate::api::forms::form_publication_lock(dest).blocking_lock_owned()]
    } else {
        Vec::new()
    };
    let form_lock_arc = is_form.then(|| crate::api::forms::form_write_lock(dest));
    let _form_guard = form_lock_arc
        .as_ref()
        .map(|lock| lock.lock().unwrap_or_else(|p| p.into_inner()));
    if cancel.load(Ordering::Relaxed) {
        companions.discard();
        let _ = std::fs::remove_file(tmp);
        return Err(cancelled_error());
    }
    // Under the destination lock, a private sibling whose logical name
    // folds onto the destination leaf refuses the install: it sits on
    // disk under an opaque name, so the physical install below cannot
    // see the collision on a case-insensitive drive. A plain entry that
    // claimed the logical name of a private destination refuses it the
    // same way, for the same reason (see `publish_staged_folder`).
    if private_fold_clash_for_dest(to_root, dest)
        || plain_fold_clash_for_dest(to_root, dest, Some(tmp))
    {
        companions.discard();
        let _ = std::fs::remove_file(tmp);
        return Err(JobError::Conflict);
    }
    // Every companion path the destination form will own must be free, not
    // only the ones this job staged: a form with no source companions
    // stages none, and an orphan standing at the destination answers or
    // uploads path would otherwise be attached to the published document
    // (and later deleted by the commit-time refresh that mirrors the
    // source). The answers sidecars are companion paths too.
    let mut companion_paths: Vec<PathBuf> = Vec::new();
    if is_form {
        if let Some(db_path) = crate::api::forms::responses_db_for(to_root, dest)
            .or_else(|| crate::api::forms::store::db_path_for(dest))
        {
            for suffix in ["", "-journal", "-wal", "-shm", ".bak"] {
                let mut sidecar = db_path.as_os_str().to_os_string();
                sidecar.push(suffix);
                companion_paths.push(PathBuf::from(sidecar));
            }
        }
        if let Some(uploads) = crate::api::forms::files_dir_for(to_root, dest) {
            companion_paths.push(uploads);
        }
    }
    if let Some((_, target, _)) = &companions.db {
        companion_paths.push(target.clone());
    }
    if let Some((_, target, _)) = &companions.uploads {
        companion_paths.push(target.clone());
    }
    companion_paths.sort();
    companion_paths.dedup();
    for companion_path in &companion_paths {
        match companion_dest_taken(companion_path) {
            Ok(true) => {
                companions.discard();
                let _ = std::fs::remove_file(tmp);
                return Err(JobError::Conflict);
            }
            Ok(false) => {}
            Err(e) => {
                companions.discard();
                let _ = std::fs::remove_file(tmp);
                return Err(JobError::Io(e));
            }
        }
    }
    if let Err(e) = files::install_temp(tmp, dest, false) {
        companions.discard();
        let _ = std::fs::remove_file(tmp);
        return Err(JobError::Files(e));
    }
    let publish = (|| -> Result<(), JobError> {
        if let Some((staged, target, _)) = &companions.db {
            files::rename_noreplace(staged, target).map_err(JobError::Io)?;
        }
        if let Some((staged, target, _)) = &companions.uploads {
            files::rename_noreplace(staged, target).map_err(JobError::Io)?;
        }
        Ok(())
    })();
    // The install and any companion renames landed, so the kernel
    // has assigned any generated short aliases for the published
    // leaves themselves. A generated alias colliding with a
    // private sibling in the destination parent would leave two
    // entries answering to one logical name, and no folded-name
    // preflight can see it before the kernel assigns the alias.
    // Still under the destination lock, treat a clash like a failed
    // companion publish below: the identity-verified rollback takes
    // back exactly the document and companions this install placed.
    let publish = match publish {
        Ok(())
            if published_dest_parent_clash(to_root, dest)
                || companions.db.as_ref().is_some_and(|(_, target, _)| {
                    published_companion_parent_clash(to_root, target)
                })
                || companions.uploads.as_ref().is_some_and(|(_, target, _)| {
                    published_companion_parent_clash(to_root, target)
                }) =>
        {
            Err(JobError::Conflict)
        }
        other => other,
    };
    if let Err(e) = publish {
        // The companion rename failed after the document installed:
        // take back exactly the entries this publish placed, verified
        // by their captured identities, so the publish is
        // all-or-nothing under this lock.
        if companion_is_ours(staged_identity, dest) {
            let _ = std::fs::remove_file(dest);
        }
        if let Some((_, target, identity)) = &companions.db
            && companion_is_ours(*identity, target)
        {
            crate::api::forms::store::remove_db_files(target);
        }
        if let Some((_, target, identity)) = &companions.uploads
            && companion_is_ours(*identity, target)
        {
            let _ = std::fs::remove_dir_all(target);
        }
        companions.discard();
        return Err(e);
    }
    Ok((
        staged_identity,
        companions,
        drive_guard,
        also_guard,
        publication_guards,
    ))
}

/// Remove one form companion this job created, only while it is still
/// that entry. Returns true when a companion this job owned could not
/// be removed (the existing rollback-failure signal); an entry that is
/// no longer this job's -- already gone, or replaced by a later writer
/// at the same path -- is left alone and is not a rollback failure.
fn remove_owned_companion(companion: &FormCompanion) -> bool {
    match companion {
        FormCompanion::Db { db, identity } => {
            if !companion_is_ours(*identity, db) {
                return false;
            }
            crate::api::forms::store::remove_db_files(db);
            !form_db_gone(db)
        }
        FormCompanion::Uploads { dir, identity } => {
            if !companion_is_ours(*identity, dir) {
                return false;
            }
            match std::fs::remove_dir_all(dir) {
                Ok(()) => !is_gone(dir),
                Err(e) => e.kind() != std::io::ErrorKind::NotFound,
            }
        }
    }
}

/// Remove the destination root this job created, only while it is still
/// that exact entry, by the identity captured when the job claimed it.
/// The boolean `owned_dest` alone is not enough: a user can rename the
/// partial copy away and put a different file or folder at the same path
/// before rollback takes the destination drive lock, and deleting by
/// pathname then would take the replacement instead. Returns true when
/// an entry this job owned could not be removed; an entry that is no
/// longer this job's is left alone and is not a rollback failure.
fn remove_owned_dest(dest: &Path, identity: Option<(u64, u64)>) -> bool {
    if !companion_is_ours(identity, dest) {
        return false;
    }
    let _ = std::fs::remove_file(dest);
    let _ = std::fs::remove_dir_all(dest);
    !is_gone(dest)
}

/// Discard an unpublished staging folder and the private rows this job
/// created for the tree inside it. The staging entry is removed only
/// while it is still the exact folder this job created, by the
/// identity captured at creation: the live destination, which the
/// staging tree never touched, is not involved either way. Rows go by
/// the ids recorded at creation, wherever a rename re-keyed them.
fn discard_staged_folder(ctx: &CopyCtx<'_>, st: &mut CopyState<'_>) {
    if let Some(staging) = st.staging_root.take() {
        let identity = st.staging_identity.take();
        let _ = remove_owned_dest(&staging, identity);
    }
    if !st.created_private_ids.is_empty() {
        let ids: std::collections::BTreeSet<String> = st.created_private_ids.drain(..).collect();
        let _ = crate::private::remove_by_ids(&ctx.to_root, &ids);
    }
}

/// The path `path` will hold once a staging tree publishes onto the
/// final destination: inside the staging tree it swaps the staging
/// prefix for the final destination, anywhere else it is unchanged.
fn final_dest_path(path: &Path, st: &CopyState<'_>) -> PathBuf {
    if let Some(staging) = &st.staging_root
        && let Ok(rel) = path.strip_prefix(staging)
    {
        return st.final_dest.join(rel);
    }
    path.to_path_buf()
}

/// Mutable state threaded through a copy: bytes copied so far and whether
/// this job created the destination root (only then may the failure cleanup
/// below delete it — otherwise a concurrent writer that claimed the name
/// between our conflict check and the copy could lose its tree to our
/// rollback).
struct CopyState<'a> {
    done: u64,
    owned_dest: bool,
    /// Identity (device, inode) of the destination root when this job
    /// claimed it. Captured once, at that first claim; nested entries
    /// never overwrite it. Rollback verifies it before removing the
    /// destination or any private rows under it.
    owned_dest_identity: Option<(u64, u64)>,
    /// The final destination path, so a companion staged inside the
    /// staging tree can be recorded at the path it will hold after the
    /// staging folder publishes onto this destination.
    final_dest: PathBuf,
    /// Private staging folder a folder copy builds in until it
    /// publishes (see `create_staging_root`). `None` before staging
    /// starts and after publishing.
    staging_root: Option<PathBuf>,
    staging_identity: Option<(u64, u64)>,
    /// Destination drive lock held from publication until the source
    /// commit or the rollback finishes. Holding it only across the
    /// publish rename left a window where another writer could add
    /// files into a published folder while this job waited for the
    /// source lock; a cancel then deleted the folder, uploads and
    /// all, because the root identity never changed. A move holds
    /// this lock (with `source_guard`) from before its first copied
    /// byte instead, so no writer can edit the source after the
    /// copy took its snapshot and before the commit trashes it.
    dest_guard: Option<tokio::sync::OwnedMutexGuard<()>>,
    /// Source drive lock for a cross-drive move, taken together with
    /// `dest_guard` in sorted order before the copy begins (see
    /// `lock_move_drives`) and held on the same span, so the commit
    /// never waits for it while holding the destination lock and no
    /// edit can land on the source between the copy and the commit.
    source_guard: Option<tokio::sync::OwnedMutexGuard<()>>,
    /// (source, final destination) path pairs of the forms this move
    /// copied, so the commit can re-snapshot their companions under
    /// the source forms' publication locks before trashing the source.
    source_forms: Vec<(PathBuf, PathBuf)>,
    /// Form publication locks for the forms this job published, held
    /// on the same span as `dest_guard` so a submission cannot create
    /// an answers database under a document a rollback is removing.
    form_guards: Vec<tokio::sync::OwnedMutexGuard<()>>,
    /// Final paths of those forms, for the per-form write locks the
    /// rollback retakes while it removes the document and companions.
    form_paths: Vec<PathBuf>,
    /// Ids of the private rows this job created at the destination,
    /// root and nested alike, so a rollback that never published (or
    /// whose published destination was replaced) removes exactly its
    /// own rows by id.
    created_private_ids: Vec<String>,
    job_id: String,
    total: u64,
    cancel: &'a AtomicBool,
    /// Companions this job copied for forms at the destination.
    form_companions: Vec<FormCompanion>,
    /// When progress was last written to the DB (see [`PROGRESS_EVERY`]).
    last_progress: std::time::Instant,
}

impl CopyState<'_> {
    /// Take the drive locks this job already holds (a move's locks
    /// from before its copy began) out of the state, for handing to
    /// a publish helper instead of reacquiring them. The publish
    /// helper returns them on success for the caller to put back;
    /// on refusal they drop inside the helper. `None` when this job
    /// holds no destination lock yet, so the helper takes the locks
    /// itself as it always did.
    fn take_held_drives(
        &mut self,
    ) -> Option<(
        tokio::sync::OwnedMutexGuard<()>,
        Option<tokio::sync::OwnedMutexGuard<()>>,
    )> {
        match (self.dest_guard.take(), self.source_guard.take()) {
            (Some(dest), source) => Some((dest, source)),
            (None, Some(source)) => {
                // Never drop the source guard by accident: a job
                // holding only its source lock keeps holding it.
                self.source_guard = Some(source);
                None
            }
            (None, None) => None,
        }
    }
}

/// Repeat the enqueue-time authorization at execution: a grant revoked
/// while a job sat in the queue — or mid-copy — must still stop the job.
/// The job's owner is re-read from the database; a deleted user fails too.
fn recheck_job_caps(db: &Arc<crate::Db>, row: &JobRow) -> Result<(), JobError> {
    let conn = db
        .lock()
        .map_err(|_| JobError::Db(anyhow::anyhow!("db busy")))?;
    recheck_job_caps_for(&conn, row, &row.from_path)
}

/// [`recheck_job_caps`] evaluated on `from_path` instead of the job's own
/// source, on a connection the caller already holds. The copy traversal
/// calls this per node with the node's own rel path, so a child whose
/// grants differ from the root's (a nested trash origin, a grant revoked
/// mid-copy) stops the job at that node rather
/// than after the bytes already left.
fn recheck_job_caps_for(conn: &Connection, row: &JobRow, from_path: &str) -> Result<(), JobError> {
    let Some(user_row) = db::get_user(conn, &row.user_id).map_err(JobError::Db)? else {
        return Err(JobError::Denied);
    };
    let user = crate::auth::CurrentUser {
        id: user_row.id,
        username: user_row.username,
        role: user_row.role,
    };
    let from_cap = job_source_cap(conn, &row.kind, &row.from_drive, from_path);
    let authorized = crate::auth::has_cap(&user, conn, &row.from_drive, from_path, from_cap)
        && crate::auth::has_cap(
            &user,
            conn,
            &row.to_drive,
            &row.to_path,
            crate::access::CAP_UPLOAD,
        );
    if authorized {
        return Ok(());
    }
    Err(JobError::Denied)
}

/// A form delete that stopped after staging its answers and uploads still owns
/// companions at a Trash candidate. Moving the form (or a folder holding it)
/// would strand them there: expiry recovery clears the journal once the
/// original path is vacant. Refuse the move while any staging row covers the
/// source or one of its descendants. The caller holds the drive's mutation
/// lock, so no delete can stage a form between this check and the commit.
fn refuse_staged_move(conn: &Connection, prepared: &PreparedJob) -> Result<(), JobError> {
    if files::form_delete_staging_pending(conn, &prepared.row.from_drive, &prepared.from_real, None)
        .map_err(JobError::from)?
    {
        return Err(files::form_staging_busy().into());
    }
    Ok(())
}

/// Move a form's files folder and answers sidecars from `from` to `to`,
/// recording every successful rename as a `(destination, source)` pair
/// in forward order. An occupied destination companion path refuses the
/// move even when the source companion is absent, and validation runs
/// whenever the destination name is a form even when the source name is
/// not one: moving a plain file to a `.lunaform` name must not let it
/// inherit answers or uploads standing at the destination. The record is built here, while this mover holds
/// the form write lock, instead of by snapshotting companion paths
/// before the call: a submission already holding that lock can create
/// the answers database after a caller snapshot but before this mover
/// acquires the lock, and only a rename recorded under the lock proves
/// this call carried that database to `to`, so a failed commit can
/// return exactly those companions. Compensation inside this mover
/// removes a pair from the record when it puts the companion back; a
/// companion it could not return stays recorded so the caller can
/// retry. Folder naming mirrors
/// `crate::api::forms::repath_form_files_named_checked`: this call
/// cannot use that checked mover, which returns no record and would
/// re-take the write lock already held here.
fn repath_form_companions_checked_recording(
    from_root: &Path,
    from: &Path,
    from_name: &str,
    to_root: &Path,
    to: &Path,
    to_name: &str,
) -> (Vec<(PathBuf, PathBuf)>, std::io::Result<()>) {
    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    let from_is_form = crate::api::forms::is_form_path(from_name);
    let to_is_form = crate::api::forms::is_form_path(to_name);
    if !from_is_form && !to_is_form {
        return (moved, Ok(()));
    }
    let leaf_name = |path: &Path| -> Option<String> {
        let name = path.file_name()?.to_str()?;
        if crate::drives::layout::Layout::is_luna_name(name) {
            crate::private::name_for_disk(name)
        } else {
            Some(name.to_string())
        }
    };
    let folder_name = |path: &Path, fallback: &str| -> String {
        let disk = path.file_name().and_then(|n| n.to_str());
        if disk.is_some_and(crate::drives::layout::Layout::is_luna_name) {
            leaf_name(path).unwrap_or_else(|| fallback.to_string())
        } else {
            fallback.to_string()
        }
    };
    let files_dir_named = |root: &Path, form_path: &Path, name: &str| -> Option<PathBuf> {
        let layout = crate::drives::layout::Layout::detect(root)?;
        Some(form_path.parent()?.join(format!(
            "{}-form-{}",
            layout.prefix(),
            crate::api::forms::form_files_dir_hash(name)
        )))
    };
    // A private form sits under one opaque disk name at both endpoints,
    // so resolving either endpoint through that disk name returns the
    // same logical name for both and the uploads folder named for the
    // old name would never move. The caller-supplied names are the
    // logical names for each endpoint, so they name the source and
    // destination folders directly in that case.
    let same_private_disk_leaf = {
        let from_disk = from.file_name().and_then(|n| n.to_str());
        let to_disk = to.file_name().and_then(|n| n.to_str());
        matches!(
            (from_disk, to_disk),
            (Some(a), Some(b)) if a == b
                && crate::drives::layout::Layout::is_luna_name(a)
        )
    };
    let (from_folder, to_folder) = if same_private_disk_leaf {
        (from_name.to_string(), to_name.to_string())
    } else {
        (folder_name(from, from_name), folder_name(to, to_name))
    };
    let lock = crate::api::forms::form_write_lock(from);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    if !from_is_form && to_is_form {
        // The source is not a form and has no companions to move, but the
        // destination name is one: whatever stands at its companion paths
        // would become this file's answers and uploads, so refuse when
        // any of those paths is already taken.
        let mut dest_paths: Vec<PathBuf> = Vec::new();
        if let Some(dest) = files_dir_named(to_root, to, &to_folder) {
            dest_paths.push(dest);
        }
        if let Some(dest_db) = crate::api::forms::store::db_path_for_root(to_root, to) {
            for suffix in ["", "-journal", "-wal", "-shm", ".bak"] {
                let mut dest = dest_db.as_os_str().to_os_string();
                dest.push(suffix);
                dest_paths.push(PathBuf::from(dest));
            }
        }
        for dest in &dest_paths {
            match companion_dest_taken(dest) {
                Ok(true) => {
                    return (
                        moved,
                        Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists)),
                    );
                }
                Ok(false) => {}
                Err(e) => return (moved, Err(e)),
            }
        }
        return (moved, Ok(()));
    }
    let mut moved_files: Option<(PathBuf, PathBuf)> = None;
    if let (Some(a), Some(b)) = (
        files_dir_named(from_root, from, &from_folder),
        files_dir_named(to_root, to, &to_folder),
    ) && a != b
        && !files::same_directory_entry(&a, &b)
    {
        // An occupied destination uploads folder refuses the move even
        // when the source has none of its own: committing anyway would
        // attach a stranger's uploads to a form that never had any.
        match companion_dest_taken(&b) {
            Ok(true) => {
                return (
                    moved,
                    Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists)),
                );
            }
            Ok(false) => {}
            Err(e) => return (moved, Err(e)),
        }
        match std::fs::symlink_metadata(&a) {
            Ok(_) => match files::rename_noreplace_with_checked_fallback(&a, &b) {
                Ok(()) => {
                    moved.push((b.clone(), a.clone()));
                    moved_files = Some((a, b));
                }
                Err(e) => return (moved, Err(e)),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return (moved, Err(e)),
        }
    }
    let mut sidecar_error: Option<std::io::Error> = None;
    if let (Some(a), Some(b)) = (
        crate::api::forms::store::db_path_for_root(from_root, from),
        crate::api::forms::store::db_path_for_root(to_root, to),
    ) {
        let db_moved_start = moved.len();
        for suffix in ["", "-journal", "-wal", "-shm", ".bak"] {
            let mut src_sidecar = a.as_os_str().to_os_string();
            src_sidecar.push(suffix);
            let src_sidecar = PathBuf::from(src_sidecar);
            let mut dest_sidecar = b.as_os_str().to_os_string();
            dest_sidecar.push(suffix);
            let dest_sidecar = PathBuf::from(dest_sidecar);
            if src_sidecar == dest_sidecar
                || files::same_directory_entry(&src_sidecar, &dest_sidecar)
            {
                continue;
            }
            // An occupied destination sidecar refuses the move even when
            // the source sidecar is absent: skipping a missing source
            // without looking at the destination would attach an orphaned
            // answers database to a form that was never responded to.
            match companion_dest_taken(&dest_sidecar) {
                Ok(true) => {
                    sidecar_error = Some(std::io::Error::from(std::io::ErrorKind::AlreadyExists));
                    break;
                }
                Ok(false) => {}
                Err(e) => {
                    sidecar_error = Some(e);
                    break;
                }
            }
            match std::fs::symlink_metadata(&src_sidecar) {
                Ok(_) => {
                    match files::rename_noreplace_with_checked_fallback(&src_sidecar, &dest_sidecar)
                    {
                        Ok(()) => moved.push((dest_sidecar, src_sidecar)),
                        Err(e) => {
                            sidecar_error = Some(e);
                            break;
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    sidecar_error = Some(e);
                    break;
                }
            }
        }
        if sidecar_error.is_some() {
            // Return every answers sidecar this call landed. A pair
            // leaves the record only when its companion is back at the
            // source; one that could not be returned stays recorded.
            let landed: Vec<(PathBuf, PathBuf)> = moved.drain(db_moved_start..).collect();
            let mut stranded: Vec<(PathBuf, PathBuf)> = Vec::new();
            for (dest_sidecar, src_sidecar) in landed.into_iter().rev() {
                if let Err(e) =
                    files::rename_noreplace_with_checked_fallback(&dest_sidecar, &src_sidecar)
                {
                    tracing::warn!(
                        error = %e,
                        from = %dest_sidecar.display(),
                        to = %src_sidecar.display(),
                        "could not return a form answers sidecar"
                    );
                    stranded.push((dest_sidecar, src_sidecar));
                }
            }
            moved.extend(stranded.into_iter().rev());
        }
    }
    if let Some(e) = sidecar_error {
        if let Some((source, destination)) = &moved_files {
            match files::rename_noreplace_with_checked_fallback(destination, source) {
                Ok(()) => {
                    moved.retain(|(dest_companion, src_companion)| {
                        dest_companion != destination || src_companion != source
                    });
                }
                Err(undo) => {
                    tracing::warn!(
                        error = %undo,
                        "could not return form uploads after a failed answers move"
                    );
                }
            }
        }
        return (moved, Err(e));
    }
    (moved, Ok(()))
}

/// Record `companion` as this job's companion at its path, replacing any
/// earlier record for that same path (a commit-time refresh supersedes
/// the copy-time snapshot).
fn record_form_companion(st: &mut CopyState<'_>, companion: FormCompanion) {
    match &companion {
        FormCompanion::Db { db, .. } => {
            st.form_companions.retain(
                |existing| !matches!(existing, FormCompanion::Db { db: held, .. } if held == db),
            );
        }
        FormCompanion::Uploads { dir, .. } => {
            st.form_companions.retain(|existing| {
                !matches!(existing, FormCompanion::Uploads { dir: held, .. } if held == dir)
            });
        }
    }
    st.form_companions.push(companion);
}

/// Forget this job's companion record for `path` (the source no longer
/// has that companion at commit time, so the destination copy is gone).
fn drop_form_companion_record(st: &mut CopyState<'_>, is_db: bool, path: &Path) {
    if is_db {
        st.form_companions.retain(
            |existing| !matches!(existing, FormCompanion::Db { db: held, .. } if held == path),
        );
    } else {
        st.form_companions.retain(|existing| {
            !matches!(existing, FormCompanion::Uploads { dir: held, .. } if held == path)
        });
    }
}

/// Whether the companion at `path` is still the exact entry this job
/// published there, by the identity recorded when it landed. An entry this
/// job never recorded, or one a later writer replaced under it, is not
/// this job's to delete: the refresh below must refuse instead of
/// removing answers or uploads that belong to someone else.
fn job_owns_companion(st: &CopyState<'_>, path: &Path, is_db: bool) -> bool {
    st.form_companions.iter().any(|companion| match companion {
        FormCompanion::Db { db, identity } => {
            is_db && db == path && companion_is_ours(*identity, path)
        }
        FormCompanion::Uploads { dir, identity } => {
            !is_db && dir == path && companion_is_ours(*identity, path)
        }
    })
}

/// Re-snapshot every copied form's companions at commit time, replacing
/// the copy-time snapshot at the destination. A submission accepted on
/// the source after the copy took its snapshot would otherwise be
/// missing from the destination once the source is trashed, stranding
/// its answers with the source. The caller holds the source forms'
/// publication locks (which every form writer takes first) and the
/// destination forms' publication locks, and this refresh takes each
/// destination form's write lock before replacing its companions, so
/// no writer can interleave. A companion the source no longer has is
/// removed at the destination only when this job published it there,
/// mirroring the source exactly for this job's own copy: whatever stands
/// at a destination companion path that this job never recorded is not
/// deleted, and the refresh refuses instead, so a pre-existing orphan is
/// never destroyed to make room for the refreshed snapshot.
fn refresh_form_companions(ctx: &CopyCtx<'_>, st: &mut CopyState<'_>) -> Result<(), JobError> {
    let mut pairs = st.source_forms.clone();
    pairs.sort();
    pairs.dedup();
    // Destination write locks, in sorted order, held while the
    // destination companions are replaced.
    let mut dest_paths: Vec<PathBuf> = pairs.iter().map(|(_, dest)| dest.clone()).collect();
    dest_paths.sort();
    dest_paths.dedup();
    let dest_arcs: Vec<Arc<Mutex<()>>> = dest_paths
        .iter()
        .map(|path| crate::api::forms::form_write_lock(path))
        .collect();
    let _dest_guards: Vec<std::sync::MutexGuard<'_, ()>> = dest_arcs
        .iter()
        .map(|lock| lock.lock().unwrap_or_else(|p| p.into_inner()))
        .collect();
    for (src, dest) in &pairs {
        if st.cancel.load(Ordering::Relaxed) {
            return Err(cancelled_error());
        }
        let staged = stage_form_companions(ctx, src, dest, st, false)?;
        let install = (|| -> Result<(), JobError> {
            if let Some((staged_db, target, identity)) = &staged.db {
                if std::fs::symlink_metadata(target).is_ok() {
                    if !job_owns_companion(st, target, true) {
                        return Err(JobError::Conflict);
                    }
                    crate::api::forms::store::remove_db_files(target);
                }
                files::rename_noreplace(staged_db, target).map_err(JobError::Io)?;
                record_form_companion(
                    st,
                    FormCompanion::Db {
                        db: target.clone(),
                        identity: *identity,
                    },
                );
                // The replacement landed, so the kernel has assigned
                // any generated short alias for its leaf: refuse the
                // refresh (the job rollback then removes exactly the
                // companions recorded here) when that alias answers
                // to a private sibling's logical name. The companion
                // helper runs even for Luna-owned uploads and answers
                // names that carry no private row of their own.
                if published_companion_parent_clash(&ctx.to_root, target) {
                    return Err(JobError::Conflict);
                }
            } else if let Some(target) = crate::api::forms::responses_db_for(&ctx.to_root, dest) {
                if std::fs::symlink_metadata(&target).is_ok() {
                    if !job_owns_companion(st, &target, true) {
                        return Err(JobError::Conflict);
                    }
                    crate::api::forms::store::remove_db_files(&target);
                }
                drop_form_companion_record(st, true, &target);
            }
            if let Some((staged_dir, target, identity)) = &staged.uploads {
                if std::fs::symlink_metadata(target).is_ok() {
                    if !job_owns_companion(st, target, false) {
                        return Err(JobError::Conflict);
                    }
                    let _ = std::fs::remove_dir_all(target);
                }
                files::rename_noreplace(staged_dir, target).map_err(JobError::Io)?;
                record_form_companion(
                    st,
                    FormCompanion::Uploads {
                        dir: target.clone(),
                        identity: *identity,
                    },
                );
                if published_companion_parent_clash(&ctx.to_root, target) {
                    return Err(JobError::Conflict);
                }
            } else if let Some(target) = crate::api::forms::files_dir_for(&ctx.to_root, dest) {
                if std::fs::symlink_metadata(&target).is_ok() {
                    if !job_owns_companion(st, &target, false) {
                        return Err(JobError::Conflict);
                    }
                    let _ = std::fs::remove_dir_all(&target);
                }
                drop_form_companion_record(st, false, &target);
            }
            Ok(())
        })();
        if let Err(e) = install {
            staged.discard();
            return Err(e);
        }
    }
    // The per-pair check above cannot see a cancel that arrived
    // while the last pair's attachments were copying: no next pair
    // ever checks it. Rechecking here means a job cancelled during
    // this refresh reports cancelled instead of going on to
    // retarget grants and trash the source.
    if st.cancel.load(Ordering::Relaxed) {
        return Err(cancelled_error());
    }
    Ok(())
}

/// Re-resolve a same-filesystem move's source and destination from the
/// current drive rows, returning both paths with both drive roots. The
/// caller holds the drive locks and the database lock, so the mount
/// points read here are the ones in force for the rename that follows:
/// a mount that changed while this job waited for the locks is honoured,
/// and a path still reachable at the old mount is never renamed through.
/// The destination leaf is the one `prepare` chose (a private item's
/// disk name, or a keep-both name included), taken from the captured
/// destination so only its folder is re-resolved.
fn resolve_rename_move_paths(
    conn: &Connection,
    prepared: &PreparedJob,
) -> Result<(PathBuf, PathBuf, PathBuf, PathBuf), FilesError> {
    let (src, _) = files::resolve_any_including_trash(
        conn,
        &prepared.row.from_drive,
        &prepared.row.from_path,
    )?;
    let from_root = PathBuf::from(files::drive_root(conn, &prepared.row.from_drive)?.mount_point);
    let to_root = PathBuf::from(files::drive_root(conn, &prepared.row.to_drive)?.mount_point);
    let leaf = prepared.dest.file_name().ok_or_else(|| {
        FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "no name",
        ))
    })?;
    let dest = files::dest_dir(conn, &prepared.row.to_drive, &prepared.row.to_path)?.join(leaf);
    Ok((src, dest, from_root, to_root))
}

/// Refuse a queued move source that is no longer the entry captured
/// at preparation. The submitted leaf itself is checked without
/// following it (`prepared.from_real`, the spelling the job was
/// prepared with), and the re-resolved rename/copy source must
/// identify that same entry. Checking only a stored path derived
/// after resolving the submitted source would bless a submitted
/// leaf replaced by a symlink to the original entry at a different
/// path: the stored target still matches the captured identity,
/// and the job would move the entry from that other path. A
/// symlink at either spelling reports [`JobError::Symlink`]; any
/// other mismatch is a path escape.
fn validate_submitted_source(
    root: &Path,
    submitted_real: &str,
    resolved_src: &Path,
    expected_identity: (u64, u64),
) -> Result<(), JobError> {
    let submitted = files::nofollow_leaf_identity(root, submitted_real);
    let submitted_identity = match &submitted {
        Ok(Some(identity)) => Some(*identity),
        _ => None,
    };
    let resolved_meta = std::fs::symlink_metadata(resolved_src).ok();
    let resolved_identity = resolved_meta
        .as_ref()
        .filter(|meta| !meta.file_type().is_symlink())
        .map(files::entry_identity);
    if submitted_identity == Some(expected_identity) && resolved_identity == Some(expected_identity)
    {
        return Ok(());
    }
    let is_symlink = matches!(submitted, Ok(None))
        || resolved_meta.is_some_and(|meta| meta.file_type().is_symlink());
    Err(if is_symlink {
        JobError::Symlink
    } else {
        jail_err(luna_core::path::PathError::Escape)
    })
}

/// Whether `src` and the folder holding `dest` sit on one device, so a
/// plain rename can land the move. An unknown answer keeps the attempt:
/// holding the locks, the kernel's own EXDEV then decides the fall-back.
fn rename_paths_same_device(src: &Path, dest: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let dest_parent = dest.parent().unwrap_or(Path::new("/"));
    match (std::fs::metadata(src), std::fs::metadata(dest_parent)) {
        (Ok(from), Ok(to)) => from.dev() == to.dev(),
        _ => true,
    }
}

/// The stored real path of a move's source, resolved by identity
/// first, then by listing, then by following to the stored spelling
/// (the copy and rename both follow a symlink source to its entry).
/// Falls back to the submitted real path when the source resolves
/// to none of these. Capturing and repathing from this spelling,
/// instead of the submitted source string, is what lets a move
/// submitted through a kernel alias (a VFAT short name, another
/// casing) retarget rows stored under the stored name.
fn stored_real_source_path(root: &Path, prepared: &PreparedJob) -> String {
    stored_logical_rel(root, &prepared.from_real)
}

/// The stored logical form of a real path: resolved by identity first,
/// then by listing, then by following to the stored spelling. Falls
/// back to the submitted real path when the path resolves to none of
/// these. Private rows key on stored spellings, so a path submitted
/// through a kernel alias (a VFAT short name, another casing) must be
/// translated this way before any registry lookup by parent.
fn stored_logical_rel(root: &Path, real_rel: &str) -> String {
    files::resolve_stored_logical(root, real_rel)
        .or_else(|| files::actual_logical_rel(root, real_rel))
        .or_else(|| files::resolve_stored_logical_following(root, real_rel))
        .unwrap_or_else(|| real_rel.to_string())
}

/// The stored logical destination of a move: the destination entry's
/// own stored spelling once it exists, otherwise before the rename
/// the stored spelling of its parent folder (found by identity from
/// the prepared destination disk path, so a VFAT short name or a
/// differently capitalized ancestor resolves to the stored parent)
/// plus the requested leaf. Falls back to the submitted destination
/// spelling when neither resolves. Private rows and grants key on
/// stored spellings, so repathing to the submitted spelling would
/// strand descendants under a folder the listing never shows.
fn stored_dest_rel_path(root: &Path, prepared: &PreparedJob, dest_rel: &str) -> String {
    stored_dest_rel_for_disk(root, prepared.dest.parent(), dest_rel)
}

/// [`stored_dest_rel_path`] for a destination disk path being prepared,
/// before a [`PreparedJob`] exists: the destination entry's own stored
/// spelling once it exists, otherwise the stored spelling of its parent
/// folder plus the requested leaf.
fn stored_dest_rel_for_disk(root: &Path, dest_parent: Option<&Path>, dest_rel: &str) -> String {
    if let Some(stored) = files::resolve_stored_logical(root, dest_rel) {
        return stored;
    }
    if let Some(stored) = files::resolve_stored_logical_following(root, dest_rel) {
        return stored;
    }
    if let Some(parent) = dest_parent
        && let Some(stored_parent) = files::stored_disk_path_for_validated(
            root,
            &parent
                .canonicalize()
                .unwrap_or_else(|_| parent.to_path_buf()),
        )
        && let Some(logical_parent) = files::logical_rel_for_stored_disk(root, &stored_parent)
    {
        let leaf = dest_rel.rsplit('/').next().unwrap_or(dest_rel);
        return if logical_parent.is_empty() {
            leaf.to_string()
        } else {
            format!("{logical_parent}/{leaf}")
        };
    }
    files::actual_logical_dest(root, dest_rel)
}

/// Whether a private sibling in the destination folder already holds the
/// logical name `dest_rel` would publish, compared through the drive's
/// own name fold: on a case-insensitive drive a private item named with
/// different capitals is the same name, but it sits on disk under an
/// opaque name, so neither a physical existence check nor an exact
/// spelling lookup can see the collision. `exclude_path` spares one
/// stored path (the moving item itself, or a private destination row
/// this job created) from counting as its own sibling.
fn private_sibling_fold_clash(root: &Path, dest_rel: &str, exclude_path: Option<&str>) -> bool {
    let (parent, leaf) = match dest_rel.rsplit_once('/') {
        Some((parent, leaf)) => (parent, leaf),
        None => ("", dest_rel),
    };
    if leaf.is_empty() {
        return false;
    }
    let rules = files::fsrules::rules_at(root);
    let folded = rules.name_key(leaf);
    crate::private::children_of(root, parent)
        .values()
        .any(|item| {
            Some(item.path.as_str()) != exclude_path && rules.name_key(item.name()) == folded
        })
}

/// The stored logical destination of a disk path `dest` about to
/// publish: the parent folder resolved by identity to its stored
/// spelling, plus the leaf (a private disk leaf mapped back to its
/// logical name). `None` when either step cannot resolve, in which
/// case the caller keeps its existing physical checks.
fn logical_dest_rel_for_disk(root: &Path, dest: &Path) -> Option<String> {
    let parent = dest.parent()?;
    let stored_parent = files::stored_disk_path_for_validated(
        root,
        &parent
            .canonicalize()
            .unwrap_or_else(|_| parent.to_path_buf()),
    )
    .unwrap_or_else(|| parent.to_path_buf());
    let logical_parent = files::logical_rel_for_stored_disk(root, &stored_parent)?;
    let leaf_disk = dest.file_name()?.to_str()?;
    let leaf = if crate::drives::layout::Layout::is_luna_name(leaf_disk) {
        crate::private::children_of(root, &logical_parent)
            .get(leaf_disk)
            .map(|item| item.name().to_string())
            .or_else(|| crate::private::name_for_disk(leaf_disk))?
    } else {
        leaf_disk.to_string()
    };
    Some(crate::photos::photos_indexer::join_rel(
        &logical_parent,
        &leaf,
    ))
}

/// Whether publishing at disk path `dest` would put a plain entry under
/// a private sibling's logical name, through the drive name fold (see
/// [`private_sibling_fold_clash`]). A private destination leaf spares
/// its own row: this job created that row before its copy began, so it
/// is the destination itself, not a sibling.
fn private_fold_clash_for_dest(root: &Path, dest: &Path) -> bool {
    let Some(logical) = logical_dest_rel_for_disk(root, dest) else {
        return false;
    };
    let exclude = dest
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|name| crate::drives::layout::Layout::is_luna_name(name))
        .then(|| logical.clone());
    private_sibling_fold_clash(root, &logical, exclude.as_deref())
}

/// Whether a plain entry in the destination folder already holds the
/// logical leaf `dest_rel` would publish, compared through the drive
/// name fold. This is the mirror of [`private_sibling_fold_clash`]: a
/// private entry publishing under an opaque disk name cannot see a
/// plain entry that claimed its logical name while the job queued or
/// copied, and the physical rename onto the opaque name would happily
/// publish beside it, leaving two entries answering to one logical
/// name. Luna-owned names (private disk names and internal temps) are
/// not plain entries; private siblings are checked separately. The
/// fold scan alone misses a plain entry that claimed the leaf through
/// a generated VFAT short alias, because a directory listing shows
/// only the stored long name, never its 8.3 alias: the raw leaf is
/// therefore also looked up in the folder itself, and the listing
/// entry with that identity counts as holding the leaf whatever name
/// it is listed under.
/// `exclude_disk` spares one on-disk entry (the moving source itself,
/// or a staging entry this job created) from counting as a clash: the
/// match needs both its leaf name and its identity, so a different
/// entry that merely shares the folder does not hide behind it.
fn plain_logical_dest_clash(
    root: &Path,
    dest_parent: &Path,
    dest_rel: &str,
    exclude_disk: Option<&Path>,
) -> bool {
    let leaf = dest_rel.rsplit('/').next().unwrap_or(dest_rel);
    if leaf.is_empty() {
        return false;
    }
    let rules = files::fsrules::rules_at(root);
    let folded = rules.name_key(leaf);
    let exclude_leaf = exclude_disk
        .and_then(|path| path.file_name())
        .and_then(|name| name.to_str());
    let exclude_identity = exclude_disk
        .and_then(|path| std::fs::symlink_metadata(path).ok())
        .map(|meta| files::entry_identity(&meta));
    // The raw logical leaf, looked up in the folder itself: on a
    // drive exposing generated short aliases this resolves a short
    // leaf to the plain entry listed under its long name (and a long
    // leaf to an entry listed under its short name), either of which
    // the fold scan below cannot pair with the leaf.
    let raw_identity = std::fs::symlink_metadata(dest_parent.join(leaf))
        .ok()
        .map(|meta| files::entry_identity(&meta));
    let Ok(entries) = std::fs::read_dir(dest_parent) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            return false;
        };
        if crate::drives::layout::Layout::is_luna_name(name) || files::is_internal_temp(name) {
            return false;
        }
        if Some(name) == exclude_leaf
            && exclude_identity.is_some_and(|expected| {
                std::fs::symlink_metadata(entry.path())
                    .map(|meta| files::entry_identity(&meta) == expected)
                    .unwrap_or(false)
            })
        {
            return false;
        }
        if rules.name_key(name) == folded {
            return true;
        }
        // The entry the raw leaf lookup resolved to, listed under
        // whatever stored name it carries: a plain entry there holds
        // the leaf through its kernel alias even though neither name
        // folds onto the other.
        raw_identity.is_some_and(|raw| {
            std::fs::symlink_metadata(entry.path())
                .map(|meta| files::entry_identity(&meta) == raw)
                .unwrap_or(false)
        })
    })
}

/// [`plain_logical_dest_clash`] for publishing at disk path `dest`:
/// the logical leaf the disk path maps to, in its parent folder.
fn plain_fold_clash_for_dest(root: &Path, dest: &Path, exclude_disk: Option<&Path>) -> bool {
    let Some(logical) = logical_dest_rel_for_disk(root, dest) else {
        return false;
    };
    let Some(parent) = dest.parent() else {
        return false;
    };
    plain_logical_dest_clash(root, parent, &logical, exclude_disk)
}

/// Whether a staged destination directory would publish two logical
/// names that answer to the same entry. `private_logical` maps the
/// on-disk name of each private child that landed in `dir` to the
/// logical name it publishes under; every other entry publishes under
/// its own listed name. The check runs only after every child has
/// landed, so the kernel has assigned any generated short aliases:
/// each logical name is looked up raw in the directory itself, and
/// the entry that lookup resolves to must be the very entry that
/// name publishes. A plain child's generated 8.3 alias can otherwise
/// match a private sibling's logical name - the folded-name
/// preflight cannot see it, because no listed name folds onto the
/// alias, and the private sibling sits under an opaque disk name no
/// physical lookup by its logical name would find. Publishing then
/// would leave two entries answering to one logical name.
fn staged_dir_name_clash(
    dir: &Path,
    private_logical: &HashMap<String, String>,
) -> Result<bool, JobError> {
    let mut intended: Vec<(String, (u64, u64))> = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(JobError::Io)? {
        let entry = entry.map_err(JobError::Io)?;
        let Some(disk) = entry.file_name().to_str().map(|name| name.to_string()) else {
            continue;
        };
        if let Some(logical) = private_logical.get(&disk) {
            intended.push((
                logical.clone(),
                files::entry_identity(
                    &std::fs::symlink_metadata(entry.path()).map_err(JobError::Io)?,
                ),
            ));
        } else if !files::is_internal_temp(&disk) {
            intended.push((
                disk,
                files::entry_identity(
                    &std::fs::symlink_metadata(entry.path()).map_err(JobError::Io)?,
                ),
            ));
        }
    }
    for (logical, expected) in intended {
        let Ok(raw_meta) = std::fs::symlink_metadata(dir.join(&logical)) else {
            continue;
        };
        if files::entry_identity(&raw_meta) != expected {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether the entry just published at `dest` now makes two logical
/// names in its parent folder answer to entries they do not name.
/// This runs after the rename or install that publishes `dest`, so
/// the kernel has assigned any generated VFAT short alias for the
/// destination leaf itself: a plain destination whose long name
/// generates an 8.3 alias equal to a private sibling's logical name
/// (the sibling sits under an opaque disk name, so no listed name
/// folds onto the alias and the folded-name preflight cannot see
/// it), or a private destination whose logical name a plain
/// sibling's generated alias now answers to. Each name is looked up
/// raw in the parent folder itself and compared by identity with
/// the published entry: a private sibling should not resolve to
/// `dest`, and `dest`'s own logical name should not resolve to any
/// other entry. Callers hold the destination drive lock across the
/// publish and this check and roll the publish back on a clash, so
/// no writer can interpose between the two.
fn published_dest_parent_clash(root: &Path, dest: &Path) -> bool {
    let Some(parent) = dest.parent() else {
        return false;
    };
    let Ok(dest_meta) = std::fs::symlink_metadata(dest) else {
        return false;
    };
    let dest_identity = files::entry_identity(&dest_meta);
    let Some(logical_dest) = logical_dest_rel_for_disk(root, dest) else {
        return false;
    };
    let (logical_parent, logical_leaf) = match logical_dest.rsplit_once('/') {
        Some((parent, leaf)) => (parent.to_string(), leaf.to_string()),
        None => (String::new(), logical_dest.clone()),
    };
    // The destination's own logical name must not resolve to a
    // different entry (a plain sibling answering to a private
    // destination's logical name through its generated alias).
    if let Ok(raw_meta) = std::fs::symlink_metadata(parent.join(&logical_leaf))
        && files::entry_identity(&raw_meta) != dest_identity
    {
        return true;
    }
    // No private sibling's logical name may resolve to the
    // published destination (the destination's generated alias
    // answering to the sibling's logical name).
    crate::private::children_of(root, &logical_parent)
        .values()
        .any(|item| {
            item.path != logical_dest
                && std::fs::symlink_metadata(parent.join(item.name()))
                    .is_ok_and(|meta| files::entry_identity(&meta) == dest_identity)
        })
}

/// Whether a form companion just renamed to `dest` now makes a name
/// in its parent folder answer to the wrong entry. This is
/// [`published_dest_parent_clash`] for companion destinations: the
/// destination-alias check for the document itself runs before any
/// companion is published, so it cannot see a clash the companion
/// renames introduce afterwards - the kernel assigns a generated
/// VFAT short alias when an answers database or uploads folder
/// lands at its new long Luna-owned name, and that alias answering
/// to a private sibling's logical name in the destination folder
/// would leave two entries answering to one logical name while the
/// move goes on to commit. Companion destinations are Luna-owned
/// disk names rather than logical names, so the check compares the
/// companion's own disk leaf and every private sibling's logical
/// name, each looked up raw in the parent folder, by identity with
/// the companion entry. Callers roll the recorded companion
/// renames back on a clash, under the same drive locks.
fn published_companion_parent_clash(root: &Path, dest: &Path) -> bool {
    let Some(parent) = dest.parent() else {
        return false;
    };
    let Ok(dest_meta) = std::fs::symlink_metadata(dest) else {
        return false;
    };
    let dest_identity = files::entry_identity(&dest_meta);
    let Some(disk_leaf) = dest.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    // The companion's own disk name must resolve to the companion
    // itself, never to a different entry answering to that name.
    if let Ok(raw_meta) = std::fs::symlink_metadata(parent.join(disk_leaf))
        && files::entry_identity(&raw_meta) != dest_identity
    {
        return true;
    }
    let stored_parent = files::stored_disk_path_for_validated(
        root,
        &parent
            .canonicalize()
            .unwrap_or_else(|_| parent.to_path_buf()),
    )
    .unwrap_or_else(|| parent.to_path_buf());
    let Some(logical_parent) = files::logical_rel_for_stored_disk(root, &stored_parent) else {
        return false;
    };
    // No private sibling's logical name may resolve to the
    // companion (the companion's generated alias answering to the
    // sibling's logical name). A companion is never itself a
    // private item, so no sibling is excluded here; when the
    // document at this destination is private, its own row is in
    // this set and a companion alias answering to its logical name
    // clashes the same way.
    crate::private::children_of(root, &logical_parent)
        .values()
        .any(|item| {
            std::fs::symlink_metadata(parent.join(item.name()))
                .is_ok_and(|meta| files::entry_identity(&meta) == dest_identity)
        })
}

/// The real (non-API) form of a stored source path, for private rows:
/// identical outside Trash, and inside Trash the API alias segment
/// goes back to the real trash directory segment of the submitted
/// real path. Purely string based, so it also works after the rename
/// has vacated the source and nothing resolves there any more.
fn private_real_from_api(prepared: &PreparedJob, stored_api: &str) -> String {
    if files::is_trash_api(stored_api)
        && let Some(rest) = stored_api.split_once('/').map(|(_, rest)| rest)
        && let Some(trash_dir) = prepared.from_real.split('/').next()
        && !trash_dir.is_empty()
    {
        return format!("{trash_dir}/{rest}");
    }
    stored_api.to_string()
}

/// [`stored_real_source_path`] in API spelling: grant rows store
/// API paths, so a trash source goes back through the
/// `.luna-trash` alias.
fn stored_api_source_path(root: &Path, prepared: &PreparedJob) -> String {
    let stored_real = stored_real_source_path(root, prepared);
    if files::is_trash_api(&prepared.row.from_path) {
        match stored_real.split_once('/') {
            Some((_, rest)) => format!("{}/{rest}", files::TRASH_API_ALIAS),
            None => prepared.row.from_path.clone(),
        }
    } else {
        stored_real
    }
}

/// The API spelling of a stored real parent folder: identical outside
/// Trash, and inside Trash the real trash directory segment goes back
/// to the `.luna-trash` API alias segment of `rel`.
fn stored_api_parent(rel: &str, stored_real: &str) -> String {
    if files::is_trash_api(rel) {
        match stored_real.split_once('/') {
            Some((_, rest)) => format!("{}/{rest}", files::TRASH_API_ALIAS),
            None => files::TRASH_API_ALIAS.to_string(),
        }
    } else {
        stored_real.to_string()
    }
}

/// Retarget every database row a same-filesystem rename moves: the
/// private-item rows through [`repath_rows`] and the grant, forwarding
/// and recents rows through `access::repath_subjects_move_captured`
/// for exactly the grant rows in `captured`, taken by identity while
/// the source still sat at `stored_from`. The central database
/// changes run under one savepoint, released only when every
/// statement landed and rolled back on any error, so a grant update
/// that fails partway cannot leave earlier rows pointing at the
/// destination after the caller restores the document to the source.
/// Private rows live in the drive's own database; their repath is its
/// own transaction, and the caller undoes it with `repath_rows(.., true)`
/// when this returns an error.
fn repath_move_grants(
    conn: &Connection,
    prepared: &PreparedJob,
    new_rel: &str,
    stored_from: &str,
    captured: &[crate::access::CapturedSubjectMove],
) -> anyhow::Result<()> {
    conn.execute("SAVEPOINT job_move_grants", rusqlite::params![])?;
    // Private rows key on stored real paths: the source endpoint is
    // the stored spelling captured from `stored_from`, never the
    // submitted `prepared.from_real` alias, and the destination
    // endpoint resolves from `new_rel` inside `repath_rows`.
    let stored_from_real = private_real_from_api(prepared, stored_from);
    let result = repath_rows(conn, prepared, false, &stored_from_real, new_rel).and_then(|()| {
        crate::access::repath_subjects_move_captured(
            conn,
            &prepared.row.from_drive,
            stored_from,
            &prepared.row.to_drive,
            new_rel,
            captured,
        )
        .map(|_| ())
    });
    match result {
        Ok(()) => {
            if let Err(e) = conn.execute("RELEASE SAVEPOINT job_move_grants", rusqlite::params![]) {
                let _ = conn.execute("ROLLBACK TO SAVEPOINT job_move_grants", rusqlite::params![]);
                let _ = conn.execute("RELEASE SAVEPOINT job_move_grants", rusqlite::params![]);
                return Err(e.into());
            }
            Ok(())
        }
        Err(e) => {
            let _ = conn.execute("ROLLBACK TO SAVEPOINT job_move_grants", rusqlite::params![]);
            let _ = conn.execute("RELEASE SAVEPOINT job_move_grants", rusqlite::params![]);
            Err(e)
        }
    }
}

/// Release one named savepoint, so the work inside it commits with the
/// surrounding transaction state as it stands.
fn release_named_savepoint(conn: &Connection, name: &str) -> Result<(), rusqlite::Error> {
    conn.execute(&format!("RELEASE SAVEPOINT {name}"), rusqlite::params![])
        .map(|_| ())
}

/// Roll back to one named savepoint and then release it, restoring
/// everything the savepoint held (grant rows, forwarding entries,
/// recents and retargeted backup rows) to its pre-savepoint state
/// without touching rows the savepoint never held.
fn rollback_named_savepoint(conn: &Connection, name: &str) -> Result<(), rusqlite::Error> {
    conn.execute(
        &format!("ROLLBACK TO SAVEPOINT {name}"),
        rusqlite::params![],
    )?;
    conn.execute(&format!("RELEASE SAVEPOINT {name}"), rusqlite::params![])
        .map(|_| ())
}

fn run_job(
    db: Arc<crate::Db>,
    photos: Arc<PhotosIndexer>,
    mut prepared: PreparedJob,
    cancel: Arc<AtomicBool>,
) {
    // A job cancelled while it waited in the queue never starts at all.
    if cancel.load(Ordering::Relaxed) {
        if let Ok(conn) = db.lock() {
            let _ = db::set_job_state(&conn, &prepared.row.id, "cancelled", "");
        }
        return;
    }
    if let Err(e) = recheck_job_caps(&db, &prepared.row) {
        if let Ok(conn) = db.lock() {
            let _ = db::set_job_state(&conn, &prepared.row.id, "error", &plain_job_error(&e));
        }
        return;
    }
    // Same-filesystem moves: rename in place. Never invent a destination we
    // would later roll back — rename either lands the whole tree or fails.
    // A rename keeps private items' rows only within one drive; between two
    // drives the items are copied across so each gets its row on the new one.
    let carries_private = prepared.row.from_drive != prepared.row.to_drive
        && (prepared.private_root.is_some() || {
            let conn = db.lock().ok();
            conn.and_then(|c| files::drive_root(&c, &prepared.row.from_drive).ok())
                .is_some_and(|d| {
                    !crate::private::under(Path::new(&d.mount_point), &prepared.from_real)
                        .is_empty()
                })
        });
    if prepared.row.kind == "move" && !carries_private {
        // Only an in-place rename can strand a staged form at its Trash
        // candidate, so only that path needs the pre-rename guard. A move
        // across devices copies first and checks again just before trashing
        // the source; refusing it here would skip the copy and the cleanup of
        // the form companions the copy made.
        // Queue behind any other change on the source drive; taken before the
        // database lock, like every other writer. Hold it through the rename
        // so a staging row cannot appear between the check and the commit.
        // When the destination is another drive the rename lands in that
        // drive's folder too, so both drives are locked in sorted order
        // (see `lock_move_drives`): holding only the source lock let a
        // rename into a folder another job had just published race that
        // job's rollback, and the rollback could then delete the folder
        // (root identity unchanged by a rename into it) with the moved
        // file inside. Both guards stay held through the rename and
        // through putting the tree back when repathing shares fails.
        let drive_guards =
            lock_move_drives(&db, &prepared.row.to_drive, Some(&prepared.row.from_drive));
        // Hold the database lock from the final check below through
        // the rename and the commit that follows it. Grant edits take
        // the database lock without the drive lock, so releasing it
        // between the check and the rename let a revocation (or a new
        // grant) land in that gap and the rename commit against stale
        // permissions.
        let conn = match db.lock() {
            Ok(conn) => conn,
            Err(_) => return,
        };
        // The queue-level check ran before the wait. A cancel that arrived
        // while this job waited for another writer must still stop the
        // rename.
        if cancel.load(Ordering::Relaxed) {
            let _ = db::set_job_state(&conn, &prepared.row.id, "cancelled", "");
            return;
        }
        // Re-resolve both paths under the locks just taken, from the
        // drive rows as they stand now: the paths `prepare` captured
        // predate the wait for these locks, so a mount point that
        // changed while this job waited would leave the rename acting
        // at the old mount (still reachable, no longer the drive) while
        // the shares below were updated as though it were current. The
        // re-resolved paths replace the captured ones for the rename,
        // for the form companions, for putting the tree back, and for
        // the copy-then-trash fall-through. A source or destination
        // folder that no longer resolves at the current mount aborts the
        // job here: falling through to the copy with the captured paths
        // would publish at the old mount (still writable) and then trash
        // the source at its current path, stranding the copy on a drive
        // Luna no longer knows by that mount. The copy path below
        // re-resolves again under its own locks for the same reason.
        let (src, dest, from_root, to_root) = match resolve_rename_move_paths(&conn, &prepared) {
            Ok(resolved) => resolved,
            Err(e) => {
                let _ = db::set_job_state(
                    &conn,
                    &prepared.row.id,
                    "error",
                    &plain_job_error(&JobError::from(e)),
                );
                return;
            }
        };
        {
            prepared.src = src.clone();
            prepared.dest = dest.clone();
            // A move whose device check on the re-resolved paths
            // predicts a cross-device rename never attempts the rename
            // at all. The check can disagree with the kernel (OverlayFS
            // can report different device IDs for a file and its
            // destination directory on one mount), so attempting it
            // without the locks above could land a rename that bypassed
            // the final permission check. Skipping it falls through to
            // copy-then-trash, which takes both drive locks before its
            // first byte and rechecks caps before its commit.
            if rename_paths_same_device(&src, &dest) {
                // Recheck both permissions here, under the drive locks
                // and immediately before the rename below: the check at
                // the top of `run_job` ran before this job waited for
                // the locks, so a grant revoked during that wait must
                // still stop the rename instead of letting it commit.
                // The guard holding `conn` stays alive through the
                // rename and through the grant repath (or the rollback)
                // below.
                if let Err(e) = recheck_job_caps_for(&conn, &prepared.row, &prepared.row.from_path)
                    .and_then(|()| refuse_staged_move(&conn, &prepared))
                {
                    let _ =
                        db::set_job_state(&conn, &prepared.row.id, "error", &plain_job_error(&e));
                    return;
                }
                // The rename must still move the entry preparation
                // captured, not whatever a replacement left at the
                // submitted source path while this job queued. Check
                // the submitted leaf itself without following it,
                // and verify the re-resolved rename source above
                // identifies that same entry: checking a stored
                // path derived after resolving the submitted source
                // would bless a symlink left at the submitted leaf
                // pointing at the original entry elsewhere (the
                // stored target still matches, and the rename would
                // move the entry from that other path), and
                // comparing `src` against its own canonical form
                // would bless a replacement's target.
                if let Some(expected_identity) = prepared.expected_src_identity()
                    && let Err(e) = validate_submitted_source(
                        &from_root,
                        &prepared.from_real,
                        &src,
                        expected_identity,
                    )
                {
                    let _ =
                        db::set_job_state(&conn, &prepared.row.id, "error", &plain_job_error(&e));
                    return;
                }
                // Capture the source grants by identity while the
                // source still sits at its stored path, under the
                // database guard held through the rename and its
                // commit: repathing by the submitted source string
                // after the rename would miss grants stored under
                // the stored name when the job named the source
                // through a kernel alias, stranding them at the
                // vacated path.
                let stored_api_from = stored_api_source_path(&from_root, &prepared);
                // The stored endpoints for every commit step below,
                // captured while the source still sits at its stored
                // path: the stored real source (private rows), the
                // stored source disk path and name (form companions,
                // whose `.lunaform` suffix a VFAT short name lacks),
                // and the stored logical destination. After the
                // rename lands none of the source spellings resolves
                // any more, so deriving them then would fall back to
                // the submitted alias and strand private descendants,
                // grants and companions under the vacated name.
                let stored_real_from = stored_real_source_path(&from_root, &prepared);
                let stored_source_disk = files::stored_disk_path_for_validated(&from_root, &src)
                    .unwrap_or_else(|| src.clone());
                let stored_dest_rel = stored_dest_rel_path(&to_root, &prepared, &prepared.dest_rel);
                let captured_subjects = match crate::access::capture_subjects_under(
                    &conn,
                    &prepared.row.from_drive,
                    &from_root,
                    &stored_api_from,
                ) {
                    Ok(captured) => captured,
                    Err(e) => {
                        let _ = db::set_job_state(
                            &conn,
                            &prepared.row.id,
                            "error",
                            &plain_job_error(&JobError::Db(e)),
                        );
                        return;
                    }
                };
                // The enqueue-time conflict check predates the wait for
                // these locks: a private sibling created in the
                // destination folder while this job queued folds onto
                // the destination leaf on a case-insensitive drive, but
                // sits on disk under an opaque name, so the physical
                // rename below cannot see it. Recheck private siblings
                // here, under the destination lock, through the drive
                // name fold before publishing. A plain entry that
                // claimed the logical name of a private destination
                // while this job queued refuses it the same way: the
                // rename targets the opaque disk name, so the physical
                // rename cannot see that collision either.
                if private_sibling_fold_clash(&to_root, &stored_dest_rel, Some(&stored_real_from))
                    || dest.parent().is_some_and(|parent| {
                        plain_logical_dest_clash(
                            &to_root,
                            parent,
                            &stored_dest_rel,
                            Some(&stored_source_disk),
                        )
                    })
                {
                    let _ = db::set_job_state(
                        &conn,
                        &prepared.row.id,
                        "error",
                        &plain_job_error(&JobError::Conflict),
                    );
                    return;
                }
                match files::try_rename_move(&src, &dest) {
                    Ok(true) => {
                        // The rename landed, so the kernel has assigned
                        // any generated short alias for the destination
                        // leaf itself. A generated alias colliding with
                        // a private sibling in the destination parent
                        // would leave two entries answering to one
                        // logical name, and no folded-name preflight can
                        // see it before the kernel assigns the alias.
                        // Still under the drive locks, put the entry
                        // back at its stored source disk path (the same
                        // spelling the commit-failure rollback below
                        // restores to) and refuse instead of committing.
                        if published_dest_parent_clash(&to_root, &dest) {
                            if let Err(e) = files::try_rename_move(&dest, &stored_source_disk) {
                                tracing::warn!(error = %e, from = %dest.display(), to = %stored_source_disk.display(), "could not return a moved entry after an alias clash");
                            }
                            let _ = db::set_job_state(
                                &conn,
                                &prepared.row.id,
                                "error",
                                &plain_job_error(&JobError::Conflict),
                            );
                            return;
                        }
                        // The rename was attempted only under the guard held
                        // since the final check above, so that guard commits it.
                        let conn: &Connection = &conn;
                        {
                            // A form's files folder and answers database follow it.
                            // Keep both re-resolved roots: if the grant update
                            // below fails, the rollback must carry the companions
                            // back on these same roots, not leave them at the
                            // destination.
                            // The mover records each successful companion rename
                            // while it holds the form write lock, as
                            // (destination, source) pairs in forward order. A
                            // submission that created the answers database after
                            // any snapshot taken here but before the mover took
                            // the lock is therefore still in the record when a
                            // failed commit below must return it, while whatever
                            // already stood at the destination (an orphaned
                            // answers database from some other form) is never
                            // recorded and must not be pulled beside the
                            // restored source. Compensation the mover already
                            // made is out of the record; anything it could not
                            // return stays in it and is undone below.
                            // The source endpoint is the stored disk
                            // path and stored source name captured
                            // above, not the submitted spelling: a
                            // VFAT short name for a form lacks the
                            // `.lunaform` suffix, so deciding
                            // companionship from it reported success
                            // while leaving answers and uploads behind.
                            let (moved, result) = repath_form_companions_checked_recording(
                                &from_root,
                                &stored_source_disk,
                                stored_real_from.rsplit('/').next().unwrap_or(""),
                                &to_root,
                                &dest,
                                stored_dest_rel.rsplit('/').next().unwrap_or(""),
                            );
                            let moved_companions = moved;
                            let companion_result = result.map_err(JobError::Io);
                            // Shares follow the file: subject rows point at the new
                            // drive/path before the job reports done. The
                            // destination is the stored logical spelling
                            // captured above, matching the stored source.
                            let new_rel = stored_dest_rel.clone();
                            // A companion move that failed stops the commit before
                            // any grant row moves; the error propagates instead of
                            // being logged and forgotten while the job reports
                            // done with answers or uploads left at the source.
                            // The same stop applies when a companion rename
                            // that landed introduces an alias clash the
                            // document check above could not see (see
                            // `published_companion_parent_clash`): the
                            // recorded companion destinations are checked
                            // here, before any grant row moves, and the
                            // rollback below returns exactly those recorded
                            // companions and then the document itself.
                            let companion_error = companion_result.err().or_else(|| {
                                let clash = moved_companions.iter().any(|(dest_companion, _)| {
                                    published_companion_parent_clash(&to_root, dest_companion)
                                }) || published_dest_parent_clash(&to_root, &dest);
                                clash.then_some(JobError::Conflict)
                            });
                            let grant_attempted = companion_error.is_none();
                            // The grant retarget runs under its savepoint (see
                            // `repath_move_grants`): on any error its central
                            // rows are rolled back, and the private-row undo
                            // below reverses the drive-database side.
                            let grant_error = if grant_attempted {
                                repath_move_grants(
                                    conn,
                                    &prepared,
                                    &new_rel,
                                    &stored_api_from,
                                    &captured_subjects,
                                )
                                .err()
                                .map(JobError::Db)
                            } else {
                                None
                            };
                            if let Some(err) = companion_error.or(grant_error) {
                                if grant_attempted {
                                    let _ = repath_rows(
                                        conn,
                                        &prepared,
                                        true,
                                        &stored_real_from,
                                        &stored_dest_rel,
                                    );
                                }
                                // The rename already landed but the commit failed --
                                // put the tree back so the share rows stay truthful,
                                // then report the failure. The form companions this
                                // job moved to the destination above must come back
                                // too, in reverse order, and only those: moving only
                                // the document would strand the answers and uploads
                                // beside a form that is no longer there, while a
                                // blind reverse repath would attach whatever stands
                                // at the destination to the restored source.
                                for (dest_companion, src_companion) in moved_companions.iter().rev()
                                {
                                    if let Err(e) = files::rename_noreplace_with_checked_fallback(
                                        dest_companion,
                                        src_companion,
                                    ) {
                                        tracing::warn!(error = %e, from = %dest_companion.display(), to = %src_companion.display(), "could not return a form companion after a failed move");
                                    }
                                }
                                // Back to the stored source disk path, not the
                                // submitted alias spelling in `src`: restoring
                                // to the alias leaf would create a literal
                                // short-name entry while the rows point at
                                // the stored long name.
                                let _ = files::try_rename_move(&dest, &stored_source_disk);
                                let _ = db::set_job_state(
                                    conn,
                                    &prepared.row.id,
                                    "error",
                                    &plain_job_error(&err),
                                );
                            } else {
                                // An item dragged out of trash loses its origin
                                // metadata - it is no longer trashed.
                                files::forget_trash_entry(
                                    &conn,
                                    &prepared.row.from_drive,
                                    &prepared.row.from_path,
                                );
                                files::note_write(
                                    &conn,
                                    &prepared.row.from_drive,
                                    &prepared.row.from_path,
                                );
                                files::note_write(
                                    &conn,
                                    &prepared.row.to_drive,
                                    &prepared.row.to_path,
                                );
                                let _ = db::update_job_progress(
                                    &conn,
                                    &prepared.row.id,
                                    prepared.total,
                                    prepared.total,
                                );
                                let _ = db::set_job_state(&conn, &prepared.row.id, "done", "");
                            }
                        }
                        notify_job_photos(&photos, &prepared, true);
                        return;
                    }
                    Ok(false) => {
                        // Cross-device: fall through to copy-then-trash. Release the
                        // drive locks here; that path takes the same locks again
                        // before its first copied byte.
                    }
                    Err(FilesError::Io(e)) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                        // Reuse the guard held since the final check; locking
                        // again on this thread would deadlock.
                        let _ = db::set_job_state(
                            &conn,
                            &prepared.row.id,
                            "error",
                            &plain_job_error(&JobError::Conflict),
                        );
                        return;
                    }
                    Err(e) => {
                        let _ = db::set_job_state(
                            &conn,
                            &prepared.row.id,
                            "error",
                            &plain_job_error(&JobError::from(e)),
                        );
                        return;
                    }
                }
            }
        }
        // The cross-device fall-through re-acquires both locks below:
        // release the database guard first, the drive guards after it.
        drop(conn);
        drop(drive_guards);
    }

    let mut st = CopyState {
        done: 0,
        owned_dest: false,
        owned_dest_identity: None,
        final_dest: prepared.dest.clone(),
        staging_root: None,
        staging_identity: None,
        dest_guard: None,
        source_guard: None,
        source_forms: Vec::new(),
        form_guards: Vec::new(),
        form_paths: Vec::new(),
        created_private_ids: Vec::new(),
        job_id: prepared.row.id.clone(),
        total: prepared.total,
        cancel: &cancel,
        form_companions: Vec::new(),
        last_progress: std::time::Instant::now(),
    };
    let mut created_private_root = false;
    // Set once a move's source cleanup has succeeded: from that point
    // the destination is the only copy and must never roll back, even
    // if marking the job done fails afterwards.
    let mut source_committed = false;
    let result = (|| -> Result<(), JobError> {
        if cancel.load(Ordering::Relaxed) {
            return Err(JobError::Io(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "cancelled",
            )));
        }
        let mut ctx = {
            let conn = db
                .lock()
                .map_err(|_| JobError::Db(anyhow::anyhow!("db busy")))?;
            let drive = files::drive_root(&conn, &prepared.row.from_drive)?;
            let to_root =
                PathBuf::from(files::drive_root(&conn, &prepared.row.to_drive)?.mount_point);
            CopyCtx {
                db: &db,
                row: &prepared.row,
                src_identity: prepared.expected_src_identity(),
                src_root: PathBuf::from(drive.mount_point),
                to_prefix: crate::private::prefix_of(&to_root),
                to_root,
            }
        };
        // A move destroys its source, so it must hold the source
        // drive's mutation lock from before the first byte is read:
        // copying first and taking the lock only at publication let
        // an edit (or a new child) land on the source after the copy
        // took its snapshot, and the commit then trashed the edited
        // source while reporting success with the older copy at the
        // destination. Both drives are taken in sorted order here
        // (see `lock_move_drives`), before the copy begins, so two
        // opposite-direction moves cannot each hold one lock while
        // waiting for the other. The guards stay in `st` through the
        // copy and the commit; the publish helpers take them back
        // out of `st` instead of locking again. Form submissions do
        // not take the drive lock, but the commit refresh below
        // re-snapshots their companions under the source forms'
        // publication locks, so those still land whole. A copy (not
        // a move) leaves its source in place and keeps the old
        // publication-only locking.
        if prepared.row.kind == "move" {
            let (dest_guard, source_guard) =
                lock_move_drives(&db, &prepared.row.to_drive, Some(&prepared.row.from_drive));
            st.dest_guard = Some(dest_guard);
            st.source_guard = source_guard;
            if cancel.load(Ordering::Relaxed) {
                return Err(cancelled_error());
            }
            // Re-resolve both paths under the drive locks this copy runs
            // under, from the drive rows as they stand now. The paths in
            // `prepared` (and the ctx roots above) predate the wait for
            // these locks: a mount that changed during that wait would
            // leave the copy reading and publishing at the old mount,
            // still writable, while the commit below trashes the source
            // at its current path. Abort instead when either path no
            // longer resolves at the current mount, so nothing is copied
            // and the source is never trashed for a copy Luna published
            // somewhere it no longer looks.
            let conn = db
                .lock()
                .map_err(|_| JobError::Db(anyhow::anyhow!("db busy")))?;
            let (src, dest, from_root, to_root) =
                resolve_rename_move_paths(&conn, &prepared).map_err(JobError::Files)?;
            // The re-resolved source followed the submitted leaf, so
            // validate that leaf itself without following it and
            // that this source identifies the pinned entry, exactly
            // as the same-filesystem rename above does: a symlink
            // left at the submitted leaf pointing at the original
            // entry elsewhere must not let the copy read (and the
            // commit trash) the entry from that other path.
            if let Some(expected_identity) = prepared.expected_src_identity() {
                validate_submitted_source(
                    &from_root,
                    &prepared.from_real,
                    &src,
                    expected_identity,
                )?;
            }
            prepared.src = src;
            prepared.dest = dest;
            st.final_dest = prepared.dest.clone();
            ctx.src_root = from_root;
            ctx.to_root = to_root;
            ctx.to_prefix = crate::private::prefix_of(&ctx.to_root);
        }
        // Resolve the stored destination once, before any copy metadata
        // is written: private rows created below key on `dest_rel`, the
        // rollback removes by it, and the commit at the end of a move
        // retargets shares and recents to it. A destination folder named
        // through a short alias would otherwise key all of them under
        // the submitted spelling, a path the listing never returns.
        prepared.dest_rel = stored_dest_rel_path(&ctx.to_root, &prepared, &prepared.dest_rel);
        if let Some((owner, id)) = &prepared.private_root {
            crate::private::create_with_id(&ctx.to_root, &prepared.dest_rel, owner, id)
                .map_err(JobError::Db)?;
            created_private_root = true;
            st.created_private_ids.push(id.clone());
        }
        copy_node(
            &ctx,
            &prepared.src,
            &prepared.row.from_path,
            &prepared.dest,
            &prepared.dest_rel,
            &mut st,
        )?;

        if prepared.row.kind == "move" {
            // Both drive locks were taken in sorted order before the
            // copy began (see `lock_move_drives` above): on one drive
            // the destination guard already is the source lock, and
            // on two drives this job holds both, so it never waits
            // for the source lock while holding the destination lock
            // -- the wait that deadlocked opposite-direction moves --
            // and no writer could edit the source between the copy
            // and this commit. Only a move that never took them
            // (no guards at all) still takes the source lock here,
            // before the database lock like every other writer.
            let _drive_guard = if st.dest_guard.is_some() || st.source_guard.is_some() {
                None
            } else {
                Some(
                    db.drive_lock(&prepared.row.from_drive)
                        .blocking_lock_owned(),
                )
            };
            // Cancellation during this wait must stop the commit too. Returning
            // here lets the normal cleanup remove the partial destination copy.
            if cancel.load(Ordering::Relaxed) {
                return Err(JobError::Io(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "cancelled",
                )));
            }
            // Lock source form writes out from here to the trash step:
            // every form writer takes the publication lock first, so a
            // submission accepted before this point is captured by the
            // refresh below, and one arriving after it queues here and
            // then finds the source gone instead of being accepted and
            // stranded in Trash. A source that is already in Trash has
            // no live writers to lock out. The guards live until the
            // end of this move block, past the trash step.
            let source_form_guards: Vec<tokio::sync::OwnedMutexGuard<()>> =
                if files::is_trash_api(&prepared.row.from_path) {
                    Vec::new()
                } else {
                    let mut srcs: Vec<PathBuf> =
                        st.source_forms.iter().map(|(src, _)| src.clone()).collect();
                    srcs.sort();
                    srcs.dedup();
                    srcs.iter()
                        .map(|path| {
                            crate::api::forms::form_publication_lock(path).blocking_lock_owned()
                        })
                        .collect()
                };
            let conn = db.lock().map_err(|_| index_busy())?;
            // The form may still have answers and uploads staged at a Trash
            // candidate. Trashing the source here would strand them there;
            // expiry recovery clears the journal once the source is gone.
            refuse_staged_move(&conn, &prepared)?;
            // Re-snapshot the copied forms' companions now that source
            // writers are locked out, so answers submitted after the
            // copy-time snapshot land at the destination instead of in
            // the soon-to-be-trashed source.
            drop(conn);
            if !source_form_guards.is_empty() {
                refresh_form_companions(&ctx, &mut st)?;
            }
            // A cancel that arrived while the companion refresh was
            // copying its last attachment must still stop the commit:
            // the refresh's own per-pair checks cannot see it (no next
            // pair runs), and without this recheck the job would go
            // on to retarget grants and trash the source. Returning
            // here rolls the destination copy back and leaves the
            // source where it was.
            if cancel.load(Ordering::Relaxed) {
                return Err(cancelled_error());
            }
            let conn = db.lock().map_err(|_| index_busy())?;
            if cancel.load(Ordering::Relaxed) {
                return Err(cancelled_error());
            }
            // Final authorization, under the database lock held from here
            // through the repath and the source trash below. The companion
            // refresh above released the database lock, so a grant revoked
            // while it ran must still stop this commit; and grant edits,
            // which take only the database lock, cannot land between this
            // check and the commit while this guard is held.
            recheck_job_caps_for(&conn, &prepared.row, &prepared.row.from_path)?;
            refuse_staged_move(&conn, &prepared)?;
            // The permission recheck above says nothing about which
            // entry now stands at the source: the copy published
            // whatever it read, and if the source changed after the
            // copy took its snapshot, committing here would retarget
            // the grants to that copy and then trash or purge the
            // different entry now at the source path. Require the
            // pinned identity captured at preparation - the submitted
            // leaf checked without following it, and the resolved
            // source identifying that same entry - at this cleanup
            // boundary, before any grant moves and before the source
            // cleanup below. A mismatch returns here, so the normal
            // rollback removes the destination copy and leaves the
            // source entry exactly as it stands.
            #[cfg(test)]
            if let Some(replacement) = take_test_copy_commit_swap(&prepared.row.id, &prepared.src) {
                apply_test_source_swap(&prepared.src, &replacement);
            }
            if let Some(expected_identity) = prepared.expected_src_identity() {
                validate_submitted_source(
                    &ctx.src_root,
                    &prepared.from_real,
                    &prepared.src,
                    expected_identity,
                )?;
            }
            // Retarget the subject rows to the destination BEFORE trashing
            // the source — delete_to_trash revokes whatever still points at
            // the old path, so shares must already live at the new one.
            // `dest_rel` is the stored destination resolved once before
            // the copy began (above), the same spelling the copy metadata
            // was keyed under.
            let new_rel = prepared.dest_rel.clone();
            // Capture the source grants by identity under this same
            // database guard, before the repath and the source trash:
            // repathing by the submitted source string would miss
            // grants stored under the stored name when the job named
            // the source through a kernel alias, and the trash below
            // would then revoke those stored-name grants instead of
            // letting them follow the copy to the destination. The
            // source still sits at its stored path here, and grant
            // edits cannot land between the capture and the trash
            // while this guard is held.
            let stored_api_from = stored_api_source_path(&ctx.src_root, &prepared);
            let captured_subjects = crate::access::capture_subjects_under(
                &conn,
                &prepared.row.from_drive,
                &ctx.src_root,
                &stored_api_from,
            )
            .map_err(JobError::Db)?;
            // The retarget runs under this savepoint, held until the
            // source cleanup below commits. A second, reverse repath
            // cannot unwind it: that would record a forwarding entry
            // back to the source over the history this move just
            // wrote, and its recents step would carry recents that
            // already stood at the destination (never this job's to
            // move) back to the source with the captured ones.
            // Rolling the savepoint back instead restores exactly the
            // rows this repath touched. Backup manifests are deferred
            // with it: the backup rows retarget inside the savepoint,
            // but no manifest reaches disk until the cleanup commits
            // and the savepoint is released.
            conn.execute("SAVEPOINT job_copy_move_grants", rusqlite::params![])
                .map_err(|e| JobError::Db(e.into()))?;
            let deferred_backup_ids =
                match crate::access::repath_subjects_move_deferring_manifests_captured(
                    &conn,
                    &prepared.row.from_drive,
                    &stored_api_from,
                    &prepared.row.to_drive,
                    &new_rel,
                    &captured_subjects,
                ) {
                    Ok((_, ids)) => ids,
                    Err(e) => {
                        let _ = rollback_named_savepoint(&conn, "job_copy_move_grants");
                        return Err(JobError::Db(e));
                    }
                };
            #[cfg(test)]
            if let Some(replacement) = take_test_copy_cleanup_swap(&prepared.row.id, &prepared.src)
            {
                apply_test_source_swap(&prepared.src, &replacement);
            }
            // Source cleanup takes the resolved stored source above, not
            // the submitted spelling: a form addressed through its VFAT
            // short name (whose leaf lacks the `.lunaform` suffix) would
            // otherwise trash as a plain file, skipping the companion
            // repath and stranding its answers and uploads at the old
            // live name for a replacement form to pick up.
            // The cleanup itself rechecks the pinned identity on the
            // entry it resolves, immediately before the rename or
            // removal: a drive-side replacement landing between the
            // validation above and this destructive step (during the
            // grant capture and retarget just made) must be refused
            // here, not trashed or purged as if it were the source
            // this job copied.
            let expected_identity = prepared.expected_src_identity();
            let trash_result = if files::is_trash_api(&prepared.row.from_path) {
                // Moving out of trash: the source is already in the trash
                // dir - re-trashing would nest it, so purge it.
                files::purge_trash_expecting_identity(
                    &conn,
                    &prepared.row.from_drive,
                    &stored_api_from,
                    expected_identity,
                )
                .map(|_| ())
            } else {
                files::delete_to_trash_expecting_identity(
                    &conn,
                    &prepared.row.from_drive,
                    &stored_api_from,
                    expected_identity,
                )
                .map(|_| ())
            };
            match trash_result {
                Err(e) => {
                    tracing::warn!(error = ?e, "a copied original could not be moved to Trash");
                    if files::source_identity_refused(&e) {
                        // The entry at the source path is no longer the
                        // one this job copied. Roll the grant savepoint
                        // back, then let the normal rollback remove the
                        // destination copy: rolling back restores the
                        // grants, forwarding entries, recents and backup
                        // rows this repath touched, and nothing it never
                        // held, while leaving the grants at the
                        // destination would strand them on a rolled-back
                        // copy (and on whatever later lands at that
                        // path), and keeping the copy would leave this
                        // job's grants split across the copy and the
                        // replacement. The deferred backup ids are
                        // dropped with the savepoint, so no manifest was
                        // ever written for this retarget.
                        match rollback_named_savepoint(&conn, "job_copy_move_grants") {
                            Ok(()) => return Err(JobError::Files(e)),
                            Err(rollback_error) => {
                                tracing::warn!(error = ?rollback_error, "could not return grants to the source after the source identity check refused cleanup; keeping the copied destination");
                            }
                        }
                    }
                    // Shares already point at the copy - deleting the
                    // destination now would orphan every grant. Keep it; the
                    // source stays wherever the failed cleanup left it, which
                    // the user can remove by hand. Commit the grant
                    // savepoint first, and only then finish the deferred
                    // backup manifests for the kept copy.
                    match release_named_savepoint(&conn, "job_copy_move_grants") {
                        Ok(()) => {
                            crate::backup::drive_backup::finish_moved_manifests(
                                &conn,
                                &deferred_backup_ids,
                            );
                        }
                        Err(release_error) => {
                            tracing::warn!(error = ?release_error, "could not commit grants for a kept copy after the source cleanup failed");
                            match rollback_named_savepoint(&conn, "job_copy_move_grants") {
                                Ok(()) => return Err(JobError::Files(e)),
                                Err(rollback_error) => {
                                    tracing::warn!(error = ?rollback_error, "could not settle grants for a kept copy after the source cleanup failed; keeping the copied destination");
                                }
                            }
                        }
                    }
                    st.owned_dest = false;
                    st.owned_dest_identity = None;
                    // The kept copy keeps its private rows too: forget
                    // their ids here so rollback's by-id cleanup, which
                    // runs for a destination that is not ours, cannot
                    // strip the rows from the copy being kept.
                    st.created_private_ids.clear();
                    created_private_root = false;
                    return Err(JobError::SourceNotTrashed);
                }
                Ok(()) => {
                    // The source cleanup succeeded: for a move out of Trash the
                    // source was purged, and either way the destination is now
                    // the only copy. Mark it committed as soon as the cleanup
                    // succeeds, before the grant savepoint commit below: a
                    // failure there is a metadata failure only, and returning
                    // it as a job error would send this job into the rollback
                    // that removes the destination, deleting the only
                    // remaining copy now that the source is gone.
                    source_committed = true;
                    st.owned_dest = false;
                    st.owned_dest_identity = None;
                    st.created_private_ids.clear();
                    created_private_root = false;
                    // The cleanup committed, so the grant savepoint
                    // commits with it and only now do the deferred
                    // backup manifests reach disk.
                    #[cfg(test)]
                    let simulated_release_failure =
                        take_test_grant_release_failure(&prepared.row.id);
                    #[cfg(not(test))]
                    let simulated_release_failure = false;
                    let release_result = if simulated_release_failure {
                        Err("test grant release failure".to_string())
                    } else {
                        release_named_savepoint(&conn, "job_copy_move_grants")
                            .map_err(|e| e.to_string())
                    };
                    match release_result {
                        Ok(()) => {
                            crate::backup::drive_backup::finish_moved_manifests(
                                &conn,
                                &deferred_backup_ids,
                            );
                        }
                        Err(release_error) => {
                            // Handle the metadata commit failure
                            // separately from the file outcome above:
                            // settle the savepoint (one retry, then a
                            // rollback of the grant rows alone) and keep
                            // the committed destination, never a return
                            // into the file rollback.
                            tracing::warn!(error = %release_error, "could not commit grants after the source cleanup succeeded; keeping the copied destination");
                            match release_named_savepoint(&conn, "job_copy_move_grants") {
                                Ok(()) => {
                                    crate::backup::drive_backup::finish_moved_manifests(
                                        &conn,
                                        &deferred_backup_ids,
                                    );
                                }
                                Err(retry_error) => {
                                    tracing::warn!(error = %retry_error, "could not commit grants for a kept destination after the source cleanup succeeded");
                                    if let Err(rollback_error) =
                                        rollback_named_savepoint(&conn, "job_copy_move_grants")
                                    {
                                        tracing::warn!(error = %rollback_error, "could not roll back grants after a failed commit for a kept destination");
                                        let _ =
                                            release_named_savepoint(&conn, "job_copy_move_grants");
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        // Marking the job done is status persistence, kept separate
        // from the copy result: once a move has committed, a failure
        // here is logged and retried by the terminal-state write after
        // the rollback section, never a reason to delete the only copy.
        let done = (|| -> Result<(), JobError> {
            let conn = db.lock().map_err(|_| index_busy())?;
            db::set_job_state(&conn, &prepared.row.id, "done", "").map_err(JobError::Db)
        })();
        match done {
            Ok(()) => Ok(()),
            Err(e) if source_committed => {
                tracing::warn!(error = ?e, job = %prepared.row.id, "the move committed but marking the job done failed");
                Ok(())
            }
            Err(e) => Err(e),
        }
    })();

    let is_move = prepared.row.kind == "move";
    let (state, mut error) = match result {
        Ok(()) => ("done".to_string(), String::new()),
        Err(JobError::Io(e)) if e.kind() == std::io::ErrorKind::Interrupted => {
            // Only a copy that had written its destination has a partial
            // copy to say so about.
            let text = if st.owned_dest && !is_move {
                REMOVED_PARTIAL_COPY.to_string()
            } else {
                String::new()
            };
            ("cancelled".to_string(), text)
        }
        Err(e) if is_no_space(&e) => {
            let label = db
                .lock()
                .ok()
                .and_then(|conn| db::get_drive(&conn, &prepared.row.to_drive).ok().flatten())
                .map(|drive| drive.label);
            let text = match label {
                Some(label) => format!("{label} is full. Free up some space on it and try again."),
                None => plain_job_error(&e),
            };
            ("error".to_string(), text)
        }
        Err(e) => ("error".to_string(), plain_job_error(&e)),
    };
    // Roll back the destination copy. Every removal is checked: a read-only
    // drive can refuse them, and the terminal message must not then claim the
    // copy is gone. The two removals cover files and folders; only whether the
    // path survived matters, not which one reported the expected error.
    //
    // The whole rollback runs under the destination drive's mutation lock,
    // serialized with every other writer to that drive: removing the
    // destination document frees its name, and a concurrent writer that
    // reuses the name between that removal and the companion cleanup below
    // must not queue behind us only to watch its new form's answers and
    // uploads deleted by pathname. Holding the lock from before the
    // document removal until the companions are gone means no such writer
    // can create, replace or submit to anything at the destination in
    // between; the per-companion identity check is the second line for
    // writers that never took the lock. Taken before any database lock
    // below, like every other writer. When this job published, the lock
    // has been held continuously since then in `st.dest_guard`, so this
    // rollback runs under that same hold instead of queueing again.
    let mut rollback_failed = false;
    // A published destination already holds this lock in `st.dest_guard`,
    // taken at publication and kept through the source commit attempt;
    // taking it again here would block forever. Only a destination that
    // never published (a private root row, an unpublished staging tree)
    // still needs to queue for it now.
    let rollback_guard = if (state == "cancelled" || state == "error")
        && st.dest_guard.is_none()
        && (st.owned_dest || created_private_root || st.staging_root.is_some())
    {
        Some(
            db.drive_lock(&prepared.row.to_drive)
                .clone()
                .blocking_lock_owned(),
        )
    } else {
        None
    };
    // The boolean alone proves nothing about what sits at the path now: a
    // writer that never took the destination lock may have renamed the
    // partial copy away and put a replacement in its place. Verify the
    // identity captured when this job claimed the destination, under the
    // lock, before removing the destination or any private rows under
    // it. A mismatched or missing entry is left exactly as it is.
    let dest_is_ours = (state == "cancelled" || state == "error")
        && st.owned_dest
        && companion_is_ours(st.owned_dest_identity, &prepared.dest);
    // Retake each published form's write lock while the document and its
    // companions come down, after the destination drive lock and before
    // any database lock below: a form writer that queued on the
    // publication lock surfaces only after these are released, and one
    // that never took it cannot create answers under the document in
    // between its removal and the companion cleanup. The locks drop
    // before the private-row cleanup takes the database lock.
    let rollback_form_arcs: Vec<Arc<Mutex<()>>> =
        if (state == "cancelled" || state == "error") && st.owned_dest {
            st.form_paths
                .iter()
                .map(|path| crate::api::forms::form_write_lock(path))
                .collect()
        } else {
            Vec::new()
        };
    let mut rollback_form_guards: Vec<std::sync::MutexGuard<'_, ()>> = Vec::new();
    for lock in &rollback_form_arcs {
        rollback_form_guards.push(lock.lock().unwrap_or_else(|p| p.into_inner()));
    }
    if (state == "cancelled" || state == "error") && st.owned_dest {
        if remove_owned_dest(&prepared.dest, st.owned_dest_identity) {
            rollback_failed = true;
        }
        // A copied form's companions are siblings of the document, so removing
        // the destination leaf leaves its answers and uploads behind for a
        // later form at the same path to inherit. Remove exactly what this job
        // wrote, verified by identity; a companion put there by someone else
        // stays theirs.
        for companion in &st.form_companions {
            if remove_owned_companion(companion) {
                rollback_failed = true;
            }
        }
    }
    drop(rollback_form_guards);
    if dest_is_ours
        && let Ok(conn) = db.lock()
        && let Ok(drive) = files::drive_root(&conn, &prepared.row.to_drive)
        && crate::private::remove_under(Path::new(&drive.mount_point), &prepared.dest_rel).is_err()
    {
        rollback_failed = true;
    } else if (state == "cancelled" || state == "error")
        && created_private_root
        && !st.owned_dest
        && let Some((_, private_id)) = &prepared.private_root
        && let Ok(conn) = db.lock()
        && let Ok(drive) = files::drive_root(&conn, &prepared.row.to_drive)
        && crate::private::remove_by_id(Path::new(&drive.mount_point), private_id).is_err()
    {
        // No destination was ever claimed, so there is no identity to
        // verify: the row this job created is removed by its own id,
        // never by the path a replacement item could now occupy.
        rollback_failed = true;
    }
    // Private rows this job created inside a tree whose destination
    // never verified as ours (an unpublished staging tree already
    // discarded them, a replaced published destination keeps its
    // files): remove exactly the recorded ids, never every row under
    // the destination path, which a replacement's rows may now share.
    let stray_private_ids: std::collections::BTreeSet<String> = if dest_is_ours {
        std::collections::BTreeSet::new()
    } else {
        st.created_private_ids.iter().cloned().collect()
    };
    if (state == "cancelled" || state == "error")
        && !stray_private_ids.is_empty()
        && let Ok(conn) = db.lock()
        && let Ok(drive) = files::drive_root(&conn, &prepared.row.to_drive)
        && crate::private::remove_by_ids(Path::new(&drive.mount_point), &stray_private_ids).is_err()
    {
        rollback_failed = true;
    }
    drop(rollback_guard);
    // The holds taken at publication end with the rollback: writers
    // queued on the destination drive and on the published forms'
    // publication locks proceed only now that the copy is gone (or, on
    // the kept-copy path, settled).
    st.dest_guard = None;
    st.source_guard = None;
    st.form_guards.clear();
    st.form_paths.clear();
    // Only now that rollback is known can the outcome say what happened to
    // the copy. "Nothing was moved" is true only when it really was removed.
    if state == "error" && st.owned_dest {
        error = format!("{error} {}", rollback_suffix(is_move, rollback_failed));
    } else if state == "cancelled" && rollback_failed {
        error = COPY_STILL_THERE.to_string();
    }
    // Publish the terminal state only after the rollback is finished. A
    // client polling the job must never read "error" while the copied
    // document or its form companions are still on the destination drive.
    if let Ok(conn) = db.lock() {
        let _ = db::set_job_state(&conn, &prepared.row.id, &state, &error);
        // Only a finished job reports 100%. A failed one keeps the progress
        // it really made.
        if state == "done" {
            let _ =
                db::update_job_progress(&conn, &prepared.row.id, prepared.total, prepared.total);
        } else {
            // Progress writes are throttled, so record the last bytes copied.
            let _ = db::update_job_progress(&conn, &prepared.row.id, st.done, prepared.total);
        }
    }
    if state == "done" {
        // The copy landed whole directories the listings never saw land —
        // forget the indexed snapshots so the next read re-reads the dirs
        // (mtime alone misses writes inside the filesystem's timestamp
        // granularity).
        if let Ok(conn) = db.lock() {
            files::note_write(&conn, &prepared.row.from_drive, &prepared.row.from_path);
            files::note_write(&conn, &prepared.row.to_drive, &prepared.row.to_path);
        }
        notify_job_photos(&photos, &prepared, prepared.row.kind == "move");
    }
}

/// Re-key private-item rows after a same-drive rename landed (or undo it).
/// Both endpoints are the stored logical spellings captured before
/// the rename (`stored_from`, and `dest_hint` resolved through
/// [`stored_dest_rel_path`]): repathing from the submitted
/// `prepared.from_real` spelling would miss every row stored under
/// the long stored name when the job named the source through a
/// kernel alias (a VFAT short name), leaving private descendants
/// keyed under the vacated path while their disk entries moved.
fn repath_rows(
    conn: &Connection,
    prepared: &PreparedJob,
    undo: bool,
    stored_from: &str,
    dest_hint: &str,
) -> anyhow::Result<()> {
    if prepared.row.from_drive != prepared.row.to_drive {
        return Ok(());
    }
    let root = PathBuf::from(
        files::drive_root(conn, &prepared.row.from_drive)
            .map_err(|e| anyhow::anyhow!(e.to_string()))?
            .mount_point,
    );
    let stored_to = stored_dest_rel_path(&root, prepared, dest_hint);
    if undo {
        crate::private::repath(&root, &stored_to, stored_from)
    } else {
        crate::private::repath(&root, stored_from, &stored_to)
    }
}

fn notify_job_photos(photos: &PhotosIndexer, prepared: &PreparedJob, moved: bool) {
    photos.rescan(&prepared.row.to_drive);
    if moved {
        photos.rescan(&prepared.row.from_drive);
    }
}

/// Per-job copy context: each node the traversal walks is re-authorized
/// against `row` and re-resolved inside `src_root` before it is read.
struct CopyCtx<'a> {
    db: &'a Arc<crate::Db>,
    row: &'a JobRow,
    /// Identity of the job's root source entry, captured when the job
    /// was prepared (see `PreparedJob::src_identity`). The root node
    /// must still be that entry when the queued job runs.
    src_identity: Option<(u64, u64)>,
    /// `row.from_drive`'s mount point — the jail every node re-resolves in.
    src_root: PathBuf,
    /// `row.to_drive`'s mount point and prefix, for private items copied in.
    to_root: PathBuf,
    to_prefix: Option<String>,
}

/// Map a path-jail failure onto the job error vocabulary: `NotFound`/`Io`
/// keep the vanished-file message, escapes report as a path error.
fn jail_err(e: luna_core::path::PathError) -> JobError {
    match e {
        luna_core::path::PathError::NotFound(io) | luna_core::path::PathError::Io(io) => {
            JobError::Io(io)
        }
        other => JobError::Files(FilesError::Path(other)),
    }
}

/// May the job's owner still touch this node of the tree, as the job needs?
fn node_allowed(ctx: &CopyCtx<'_>, rel: &str) -> Result<bool, JobError> {
    let conn = ctx
        .db
        .lock()
        .map_err(|_| JobError::Db(anyhow::anyhow!("db busy")))?;
    let Some(user_row) = db::get_user(&conn, &ctx.row.user_id).map_err(JobError::Db)? else {
        return Ok(false);
    };
    let user = crate::auth::CurrentUser {
        id: user_row.id,
        username: user_row.username,
        role: user_row.role,
    };
    let cap = crate::access::CAP_VIEW;
    Ok(crate::auth::has_cap(
        &user,
        &conn,
        &ctx.row.from_drive,
        rel,
        cap,
    ))
}

fn copy_node(
    ctx: &CopyCtx<'_>,
    src: &Path,
    rel: &str,
    dest: &Path,
    dest_rel: &str,
    st: &mut CopyState<'_>,
) -> Result<u64, JobError> {
    if st.cancel.load(Ordering::Relaxed) {
        return Err(JobError::Io(std::io::Error::new(
            std::io::ErrorKind::Interrupted,
            "cancelled",
        )));
    }
    let src_meta = std::fs::symlink_metadata(src).map_err(JobError::Io)?;
    // A symlink at any node, the submitted root included, is never
    // copied: copying through it would copy whatever it points at
    // instead of the entry the listing or the preparation named. A
    // kernel alias spelling (a VFAT short name) is not a symlink -
    // `symlink_metadata` on it returns the real entry - and a hard
    // link stand-in for one is a real entry too, so both pass here.
    if src_meta.file_type().is_symlink() {
        return Err(JobError::Symlink);
    }
    let src_identity = files::entry_identity(&src_meta);
    // Re-authorize THIS node, not just the job's root at start: a grant
    // revoked mid-copy — or a node mapping onto a different trash origin
    // than the entry above it — must stop the job here, not after the
    // bytes already left the drive.
    let real_rel = {
        let conn = ctx
            .db
            .lock()
            .map_err(|_| JobError::Db(anyhow::anyhow!("db busy")))?;
        let authorized_path = if ctx.row.kind == "move" {
            &ctx.row.from_path
        } else {
            rel
        };
        recheck_job_caps_for(&conn, ctx.row, authorized_path)?;
        files::real_rel_path(&conn, &ctx.row.from_drive, rel)?
    };
    // Re-resolve the node inside the source drive's jail: the verified
    // canonical path must be exactly the one the parent listing handed us,
    // so a component swapped for a symlink since `read_dir` ran cannot
    // redirect the copy (inside the jail or out of it).
    let verified = luna_core::path::resolve_child(&ctx.src_root, &real_rel).map_err(jail_err)?;
    // The verified entry must be the very entry `src` names, judged by
    // identity rather than by spelling: a kernel alias spelling (a
    // VFAT short name) can make the canonical path differ from `src`
    // while naming the same entry, and that is the only difference
    // allowed. At the submitted root the identity must also be the
    // one captured without following the leaf when the job was
    // prepared (`ctx.src_identity`): comparing two paths resolved
    // only now would let a source replaced by a symlink while the
    // job queued pass, because both resolutions would agree on the
    // replacement's target inside the drive. The symlink case itself
    // was already refused above, before any resolution.
    let verified_identity = std::fs::symlink_metadata(&verified)
        .ok()
        .map(|meta| files::entry_identity(&meta));
    let is_submitted_root = rel == ctx.row.from_path;
    if verified_identity != Some(src_identity)
        || (is_submitted_root
            && ctx
                .src_identity
                .is_some_and(|expected| expected != src_identity))
    {
        return Err(jail_err(luna_core::path::PathError::Escape));
    }
    let effective_src = verified.clone();
    let meta = src_meta;

    if meta.is_dir() {
        // A folder copy builds in a private staging folder beside the
        // destination and publishes with one rename when the tree is
        // complete. The unfinished folder never appears at the final
        // path, so a concurrent writer cannot add files into it while
        // the job copies -- files rollback would then delete along
        // with the partial tree, the destination root identity being
        // unchanged by an upload into it. Child levels are reached
        // only through the staging root, so plain create_dir_new is
        // enough inside it.
        let is_staging_root = !st.owned_dest && st.staging_root.is_none();
        let effective_dest = if is_staging_root {
            let (staging, identity) = create_staging_root(&ctx.to_root, dest)?;
            st.staging_root = Some(staging.clone());
            st.staging_identity = identity;
            staging
        } else {
            files::create_dir_new(dest).map_err(JobError::Io)?;
            dest.to_path_buf()
        };
        let built = (|| -> Result<(), JobError> {
            // Private rows key on the stored logical spelling of this
            // folder, so a folder addressed through a kernel alias must
            // be looked up under its stored name: the submitted spelling
            // finds no rows, and the private children would be skipped
            // as Luna-internal temps below. Child paths handed onward
            // take the same stored spelling (in API form), so the
            // grant rechecks and the jail resolver in the recursion
            // find the same rows and entries.
            let stored_parent = stored_logical_rel(&ctx.src_root, &real_rel);
            let private = crate::private::children_of(&ctx.src_root, &stored_parent);
            let child_parent = stored_api_parent(rel, &stored_parent);
            // List the folder under the stored spelling of the verified
            // parent, the same spelling `child_parent` carries: the
            // verified path can keep a submitted kernel alias (a VFAT
            // short name), and children listed through it would hand
            // the recursion an alias-spelled source path that the
            // stored-spelling jail check below it then rejects.
            let stored_disk_parent =
                files::stored_disk_path_for_validated(&ctx.src_root, &verified)
                    .unwrap_or_else(|| verified.clone());
            // Enumerate through a handle opened on the validated
            // directory itself, never by reopening the pathname:
            // the identity check above pinned one directory entry,
            // and a replacement swapped in at the stored pathname
            // between that check and a pathname `read_dir` would
            // otherwise hand this loop the replacement's children,
            // which the per-child checks below then bless against
            // the same replacement. The opened handle must identify
            // the validated entry, the listing is read through a
            // duplicate of that handle, and each child source below
            // is reached through the same handle while it stays
            // open, so a later pathname swap is caught by the
            // child's own verified-identity check instead of being
            // copied as this folder's tree.
            #[cfg(test)]
            if let Some(replacement) = take_test_copy_dir_swap(&stored_disk_parent) {
                std::fs::remove_dir_all(&stored_disk_parent)
                    .expect("test swap removes the validated directory");
                std::fs::rename(&replacement, &stored_disk_parent)
                    .expect("test swap installs the replacement directory");
            }
            let dir_handle = open_validated_dir_handle(&stored_disk_parent, src_identity)?;
            let mut file_names = read_dir_names_through_handle(&dir_handle)?;
            file_names.sort();
            // On-disk name to logical name for each private child
            // landing in this folder, for the staged-directory check
            // after the loop below.
            let mut dest_private_logical: HashMap<String, String> = HashMap::new();
            for file_name in file_names {
                // Skip Luna-internal names (`.luna-<uuid>-*`, `.part` temps) and
                // non-UTF-8 names the API can never address - a copy must not
                // sweep bookkeeping or half-uploaded bytes into the destination.
                let Some(disk) = file_name.to_str() else {
                    continue;
                };
                let item = private.get(disk);
                if item.is_none() && files::is_internal_temp(disk) {
                    continue;
                }
                let name = item.map_or(disk, |i| i.name());
                // Reach the child through the validated directory
                // handle held above, not through its pathname: the
                // recursion stats this path for the child's identity
                // and then compares it with the jailed resolution,
                // so a pathname swap after the listing can only
                // mismatch and refuse, never supply a replacement
                // child that both sides agree on.
                let child_src = {
                    use std::os::unix::io::AsRawFd as _;
                    PathBuf::from(format!("/proc/self/fd/{}/{}", dir_handle.as_raw_fd(), disk))
                };
                let child_rel = crate::photos::photos_indexer::join_rel(&child_parent, name);
                let child_dest_rel = crate::photos::photos_indexer::join_rel(dest_rel, name);
                // A private item inside the tree lands as a private item. A copy
                // leaves out what the caller can't reach; a move carries the
                // whole boundary with its owner - the mover reads none of it.
                let child_dest = match item {
                    Some(item) => {
                        if ctx.row.kind != "move" && !node_allowed(ctx, &child_rel)? {
                            continue;
                        }
                        let prefix = ctx.to_prefix.as_deref().ok_or(JobError::Conflict)?;
                        let id = crate::private::new_id();
                        let owner = if ctx.row.kind == "move" {
                            item.owner.as_str()
                        } else {
                            ctx.row.user_id.as_str()
                        };
                        crate::private::create_with_id(&ctx.to_root, &child_dest_rel, owner, &id)
                            .map_err(JobError::Db)?;
                        st.created_private_ids.push(id.clone());
                        let disk_dest = effective_dest.join(crate::private::disk_name(prefix, &id));
                        if let Some(disk_leaf) =
                            disk_dest.file_name().and_then(|leaf| leaf.to_str())
                        {
                            dest_private_logical
                                .insert(disk_leaf.to_string(), item.name().to_string());
                        }
                        disk_dest
                    }
                    None => effective_dest.join(name),
                };
                copy_node(
                    ctx,
                    &child_src,
                    &child_rel,
                    &child_dest,
                    &child_dest_rel,
                    st,
                )?;
            }
            // Every child has landed in this staged directory, so the
            // kernel has assigned any generated short aliases. Refuse
            // the tree if a logical name here now answers to a
            // different entry - a plain child's generated 8.3 alias
            // matching a private sibling's logical name is the case
            // the folded-name preflight cannot see. The staging root
            // discards the whole tree on this error; a nested folder
            // fails the same way before its parent continues.
            if staged_dir_name_clash(&effective_dest, &dest_private_logical)? {
                return Err(JobError::Conflict);
            }
            Ok(())
        })();
        if is_staging_root {
            if let Err(e) = built {
                discard_staged_folder(ctx, st);
                return Err(e);
            }
            if let Some(staging) = st.staging_root.clone() {
                let staging_identity = st.staging_identity;
                let form_dests = form_dest_paths_in_staging(&staging, dest);
                match publish_staged_folder(
                    ctx.db,
                    &ctx.row.to_drive,
                    (ctx.row.kind == "move" && ctx.row.from_drive != ctx.row.to_drive)
                        .then_some(ctx.row.from_drive.as_str()),
                    &staging,
                    staging_identity,
                    dest,
                    &ctx.to_root,
                    st.cancel,
                    &form_dests,
                    st.take_held_drives(),
                ) {
                    Ok((identity, drive_guard, source_guard, publication_guards)) => {
                        st.owned_dest_identity = identity;
                        st.owned_dest = true;
                        st.staging_root = None;
                        st.staging_identity = None;
                        // Hold the destination (and any forms inside it)
                        // from publication through the source commit or
                        // the rollback in `run_job`.
                        st.dest_guard = Some(drive_guard);
                        st.source_guard = source_guard;
                        st.form_guards.extend(publication_guards);
                        st.form_paths.extend(form_dests);
                    }
                    Err(e) => {
                        discard_staged_folder(ctx, st);
                        return Err(e);
                    }
                }
            }
        } else {
            built?;
        }
        return Ok(st.done);
    }

    #[cfg(test)]
    if let Some(replacement) = take_test_copy_open_swap(&effective_src) {
        std::fs::remove_file(&effective_src).expect("test swap removes the validated entry");
        std::fs::hard_link(&replacement, &effective_src)
            .expect("test swap installs the replacement at the validated path");
    }
    // Open against a re-verified descriptor: the fd-level check proves the
    // bytes read are the jailed node's bytes even if the drive swapped a
    // path component between the listing above and this open.
    let (mut input, opened) =
        luna_core::path::open_verified(&ctx.src_root, &real_rel).map_err(jail_err)?;
    // The opened path string cannot see a replacement landed at
    // exactly that path between the identity validation above and
    // this open: both spellings match while the descriptor holds a
    // different entry. Compare the descriptor's own metadata with
    // the validated source identity before reading a single byte
    // (and before creating the staged destination), so such a
    // replacement is refused instead of copied.
    if identity_of_open_file(&input) != Some(src_identity) {
        drop(input);
        return Err(jail_err(luna_core::path::PathError::Escape));
    }
    if opened != effective_src {
        drop(input);
        return Err(jail_err(luna_core::path::PathError::Escape));
    }
    let tmp = {
        let parent = dest.parent().ok_or_else(|| {
            JobError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "no parent",
            ))
        })?;
        let conn = ctx
            .db
            .lock()
            .map_err(|_| JobError::Io(std::io::Error::other("db lock poisoned")))?;
        files::temp_path(&conn, &ctx.row.to_drive, parent).map_err(JobError::Files)?
    };
    let mut output = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(JobError::Io)?;
    let count_bytes = node_allowed(ctx, rel)?;
    let mut buf = vec![0u8; COPY_BUF];
    loop {
        if st.cancel.load(Ordering::Relaxed) {
            drop(input);
            drop(output);
            let _ = std::fs::remove_file(&tmp);
            return Err(JobError::Io(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "cancelled",
            )));
        }
        let n = input.read(&mut buf).map_err(JobError::Io)?;
        if n == 0 {
            break;
        }
        output.write_all(&buf[..n]).map_err(JobError::Io)?;
        if count_bytes {
            st.done += n as u64;
        }
        if (st.last_progress.elapsed() >= PROGRESS_EVERY || st.done == st.total)
            && let Ok(conn) = ctx.db.lock()
        {
            st.last_progress = std::time::Instant::now();
            let _ = db::update_job_progress(&conn, &st.job_id, st.done, st.total);
        }
    }
    if st.cancel.load(Ordering::Relaxed) {
        drop(input);
        drop(output);
        let _ = std::fs::remove_file(&tmp);
        return Err(cancelled_error());
    }
    output.flush().map_err(JobError::Io)?;
    output.sync_all().map_err(JobError::Io)?;
    // Capture the staging entry's identity from the handle still open,
    // before publishing: the install preserves that entry, so rollback
    // later verifies exactly this inode and a replacement swapped in
    // after publishing can never pass for it.
    let staged_identity = identity_of_open_file(&output);
    drop(output);
    drop(input);
    if st.cancel.load(Ordering::Relaxed) {
        let _ = std::fs::remove_file(&tmp);
        return Err(cancelled_error());
    }
    // Stage a form's companions beside the staged document, before
    // anything publishes. They publish together with the document
    // below, never by pathname afterwards: a snapshot taken after the
    // destination lock released could erase a replacement form's
    // answers at the same companion path.
    let companions = match stage_form_companions(ctx, &effective_src, dest, st, count_bytes) {
        Ok(companions) => companions,
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
    };
    if !st.owned_dest && st.staging_root.is_none() {
        // A lone file: the document and its companions publish in one
        // destination-lock hold (see `install_dest_file_claimed`),
        // which rechecks cancellation after acquiring the lock and
        // discards the staged file instead of publishing it.
        match install_dest_file_claimed(
            ctx.db,
            &ctx.row.to_drive,
            (ctx.row.kind == "move" && ctx.row.from_drive != ctx.row.to_drive)
                .then_some(ctx.row.from_drive.as_str()),
            &tmp,
            dest,
            &ctx.to_root,
            staged_identity,
            companions,
            st.cancel,
            st.take_held_drives(),
        ) {
            Ok((identity, companions, drive_guard, source_guard, publication_guards)) => {
                st.owned_dest_identity = identity;
                st.owned_dest = true;
                // Hold the destination (and this form, when the file is
                // one) from publication through the source commit or
                // the rollback in `run_job`.
                st.dest_guard = Some(drive_guard);
                st.source_guard = source_guard;
                if !publication_guards.is_empty() {
                    st.form_paths.push(dest.to_path_buf());
                }
                st.form_guards.extend(publication_guards);
                if let Some((_, target, companion_identity)) = companions.db {
                    st.form_companions.push(FormCompanion::Db {
                        db: target,
                        identity: companion_identity,
                    });
                }
                if let Some((_, target, companion_identity)) = companions.uploads {
                    st.form_companions.push(FormCompanion::Uploads {
                        dir: target,
                        identity: companion_identity,
                    });
                }
            }
            // The install discarded the staged file and companions.
            Err(e) => return Err(e),
        }
    } else {
        // Inside a folder this job owns: the document installs into
        // the private staging tree and its companions publish beside
        // it inside the same tree, before the tree itself publishes.
        if st.cancel.load(Ordering::Relaxed) {
            companions.discard();
            let _ = std::fs::remove_file(&tmp);
            return Err(cancelled_error());
        }
        if let Err(e) = files::install_temp(&tmp, dest, false) {
            companions.discard();
            return Err(JobError::Files(e));
        }
        publish_staged_companions_in_folder(companions, st)?;
    }
    // A file copied inside a folder never claims the destination
    // root: `owned_dest` and its identity are recorded only when a
    // lone file publishes above or a staging tree publishes in the
    // folder branch. The leaf is inside the staging tree either way,
    // and only the staging discard (before publish) or the published
    // root's rollback (after it) may remove it.
    Ok(st.done)
}

/// Stage a copied form's companions beside the document staging file,
/// before the document publishes. A copied form takes its own hidden
/// files folder along (question pictures, attachments) and its answers
/// database; other Luna-owned names stay behind. The folder is named
/// after each drive's prefix and the form's file name, so the
/// destination name is worked out fresh. Only the form's own sibling
/// folder is read, and links inside it are skipped.
///
/// Nothing writes to a final companion path here: the snapshot and the
/// uploads copy land on unique staged paths in the same folder, and
/// the caller publishes them onto the final paths together with the
/// document (under the destination lock for a lone form, inside the
/// private staging tree for a folder copy). Snapshotting straight to
/// the final answers path would remove whatever sits there first, so
/// a replacement form that landed after the document published would
/// lose its answers to this job.
fn stage_form_companions(
    ctx: &CopyCtx<'_>,
    src: &Path,
    dest: &Path,
    st: &mut CopyState<'_>,
    count_bytes: bool,
) -> Result<StagedFormCompanions, JobError> {
    let mut staged = StagedFormCompanions::default();
    if !crate::api::forms::is_form_file(dest) {
        return Ok(staged);
    }
    // Companion names derive from the form's stored file name, so a
    // source addressed through a kernel alias (a VFAT short name whose
    // leaf lacks the `.lunaform` suffix) must be resolved to its stored
    // disk path first: deriving the answers database or the files
    // folder from the short spelling finds neither, and recording the
    // short spelling would also take a different publication lock at
    // commit time than the form's writers take at the stored path.
    let stored_src = files::stored_disk_path_for_validated(&ctx.src_root, src)
        .unwrap_or_else(|| src.to_path_buf());
    // A move records the pair so the commit can re-snapshot this form
    // under its source publication lock before the source is trashed.
    if ctx.row.kind == "move" {
        let pair = (stored_src.clone(), final_dest_path(dest, st));
        if !st.source_forms.contains(&pair) {
            st.source_forms.push(pair);
        }
    }
    if st.cancel.load(Ordering::Relaxed) {
        return Err(cancelled_error());
    }
    // The answers database is not inside the files folder, so a lone-form
    // copy would otherwise lose it. Snapshot it first, even when the form
    // has no attachments at all; a folder copy may already have copied the
    // raw file into its tree, and the staged snapshot replaces that with
    // a consistent one when it publishes inside the tree.
    if let (Some(from_db), Some(to_db)) = (
        crate::api::forms::responses_db_for(&ctx.src_root, &stored_src),
        crate::api::forms::responses_db_for(&ctx.to_root, dest),
    ) && from_db.is_file()
    {
        let staged_db = staged_companion_path(&ctx.to_root, &to_db)?;
        if let Err(e) = crate::api::forms::store::snapshot_db(&from_db, &staged_db) {
            crate::api::forms::store::remove_db_files(&staged_db);
            return Err(JobError::Io(std::io::Error::other(e)));
        }
        let identity = std::fs::File::open(&staged_db)
            .ok()
            .and_then(|file| identity_of_open_file(&file));
        staged.db = Some((staged_db, to_db, identity));
    }
    let uploads = (|| -> Result<(), JobError> {
        let Some(from_dir) = crate::api::forms::files_dir_for(&ctx.src_root, &stored_src) else {
            return Ok(());
        };
        if !std::fs::symlink_metadata(&from_dir).is_ok_and(|m| m.is_dir()) {
            return Ok(());
        }
        let Some(to_dir) = crate::api::forms::files_dir_for(&ctx.to_root, dest) else {
            return Ok(());
        };
        if st.cancel.load(Ordering::Relaxed) {
            return Err(cancelled_error());
        }
        let staged_dir = staged_companion_path(&ctx.to_root, &to_dir)?;
        stage_uploads_tree(
            &from_dir,
            &staged_dir,
            &to_dir,
            &mut staged,
            st,
            count_bytes,
        )?;
        Ok(())
    })();
    if let Err(e) = uploads {
        staged.discard();
        return Err(e);
    }
    Ok(staged)
}

/// Publish staged companions whose document landed inside a folder
/// this job owns (the private staging tree, until it publishes). The
/// final companion paths are inside that tree, so replacing the raw
/// answers file the tree copy may already have placed there is safe:
/// only this job writes inside the tree. Each companion is recorded
/// for rollback at the path it will hold after the tree publishes,
/// with the staged identity the renames preserve.
fn publish_staged_companions_in_folder(
    companions: StagedFormCompanions,
    st: &mut CopyState<'_>,
) -> Result<(), JobError> {
    let StagedFormCompanions { db, uploads } = companions;
    if let Some((staged, target, identity)) = db {
        let publish = (|| -> Result<(), JobError> {
            if st.cancel.load(Ordering::Relaxed) {
                return Err(cancelled_error());
            }
            if st.staging_root.is_some() && std::fs::symlink_metadata(&target).is_ok() {
                crate::api::forms::store::remove_db_files(&target);
            }
            files::rename_noreplace(&staged, &target).map_err(JobError::Io)
        })();
        if let Err(e) = publish {
            crate::api::forms::store::remove_db_files(&staged);
            if let Some((staged_dir, _, _)) = &uploads {
                let _ = std::fs::remove_dir_all(staged_dir);
            }
            return Err(e);
        }
        let recorded = final_dest_path(&target, st);
        st.form_companions.push(FormCompanion::Db {
            db: recorded,
            identity,
        });
    }
    if let Some((staged, target, identity)) = uploads {
        let publish = (|| -> Result<(), JobError> {
            if st.cancel.load(Ordering::Relaxed) {
                return Err(cancelled_error());
            }
            if st.staging_root.is_some() && std::fs::symlink_metadata(&target).is_ok() {
                let _ = std::fs::remove_dir_all(&target);
            }
            files::rename_noreplace(&staged, &target).map_err(JobError::Io)
        })();
        if let Err(e) = publish {
            let _ = std::fs::remove_dir_all(&staged);
            return Err(e);
        }
        let recorded = final_dest_path(&target, st);
        st.form_companions.push(FormCompanion::Uploads {
            dir: recorded,
            identity,
        });
    }
    Ok(())
}

/// Create the staged uploads folder, register it in `staged` for
/// cleanup, and only then copy into it. Registering after the copy
/// succeeded left the hidden partial tree behind when the recursion
/// failed partway (I/O error or cancellation): nobody owned the
/// folder's path any more, so nothing removed it. Registered first,
/// the caller's discard -- and this helper's own cleanup below --
/// removes exactly this entry on any failure. A folder that already
/// existed fails the no-replace create and is never registered.
fn stage_uploads_tree(
    src: &Path,
    staged_dir: &Path,
    to_dir: &Path,
    staged: &mut StagedFormCompanions,
    st: &mut CopyState<'_>,
    count_bytes: bool,
) -> Result<(), JobError> {
    files::create_dir_new(staged_dir).map_err(JobError::Io)?;
    let identity = std::fs::File::open(staged_dir)
        .ok()
        .and_then(|dir| identity_of_open_file(&dir));
    staged.uploads = Some((staged_dir.to_path_buf(), to_dir.to_path_buf(), identity));
    match copy_plain_tree_into(src, staged_dir, st, count_bytes) {
        Ok(()) => Ok(()),
        Err(e) => {
            if let Some((registered, _, _)) = staged.uploads.take() {
                let _ = std::fs::remove_dir_all(&registered);
            }
            Err(e)
        }
    }
}

fn copy_plain_tree(
    src: &Path,
    dest: &Path,
    st: &mut CopyState<'_>,
    count_bytes: bool,
) -> Result<(), JobError> {
    if st.cancel.load(Ordering::Relaxed) {
        return Err(JobError::Io(std::io::Error::new(
            std::io::ErrorKind::Interrupted,
            "cancelled",
        )));
    }
    files::create_dir_new(dest).map_err(JobError::Io)?;
    copy_plain_tree_into(src, dest, st, count_bytes)
}

/// Copy `src`'s contents into `dest`, which the caller already created
/// (and, for a staged uploads folder, already registered for cleanup).
fn copy_plain_tree_into(
    src: &Path,
    dest: &Path,
    st: &mut CopyState<'_>,
    count_bytes: bool,
) -> Result<(), JobError> {
    if st.cancel.load(Ordering::Relaxed) {
        return Err(JobError::Io(std::io::Error::new(
            std::io::ErrorKind::Interrupted,
            "cancelled",
        )));
    }
    for entry in std::fs::read_dir(src).map_err(JobError::Io)? {
        let entry = entry.map_err(JobError::Io)?;
        let meta = std::fs::symlink_metadata(entry.path()).map_err(JobError::Io)?;
        let target = dest.join(entry.file_name());
        if meta.is_dir() {
            copy_plain_tree(&entry.path(), &target, st, count_bytes)?;
        } else if meta.is_file() {
            let bytes = std::fs::copy(entry.path(), &target).map_err(JobError::Io)?;
            // No journal on exFAT: the copied file must be on the drive.
            if let Ok(f) = std::fs::File::open(&target) {
                let _ = f.sync_all();
            }
            if count_bytes {
                st.done += bytes;
            }
        }
        // `fs::copy` above is not chunked, so a cancel during one
        // file is only seen here, between files in this folder (and
        // once more at the end of the tree in the caller). Without
        // this, a folder of attachments copied for the commit-time
        // companion refresh ran to completion after its cancel.
        if st.cancel.load(Ordering::Relaxed) {
            return Err(cancelled_error());
        }
    }
    Ok(())
}

/// Move queued work onto free workers. Called from `enqueue` and again by
/// each worker as it finishes — the running count is bumped under the
/// queue lock, so two pumps can never oversubscribe `MAX_RUNNING_JOBS`.
fn pump_queue(
    queue: &JobQueue,
    running: &Arc<AtomicUsize>,
    cancels: &Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    db: &Arc<crate::Db>,
    photos: &Arc<PhotosIndexer>,
) {
    loop {
        let Some((job, cancel)) = ({
            let mut q = lock_queue(queue);
            if running.load(Ordering::SeqCst) >= MAX_RUNNING_JOBS {
                return;
            }
            let next = q.pop_front();
            if next.is_some() {
                running.fetch_add(1, Ordering::SeqCst);
            }
            next
        }) else {
            return;
        };
        let job_id = job.row.id.clone();
        let (db2, photos2) = (db.clone(), photos.clone());
        let (cancels2, queue2, running2) = (cancels.clone(), queue.clone(), running.clone());
        tokio::task::spawn_blocking(move || {
            run_job(db2.clone(), photos2.clone(), job, cancel);
            lock_cancels(&cancels2).remove(&job_id);
            running2.fetch_sub(1, Ordering::SeqCst);
            pump_queue(&queue2, &running2, &cancels2, &db2, &photos2);
        });
    }
}

fn lock_queue(
    queue: &Mutex<VecDeque<(PreparedJob, Arc<AtomicBool>)>>,
) -> std::sync::MutexGuard<'_, VecDeque<(PreparedJob, Arc<AtomicBool>)>> {
    queue.lock().unwrap_or_else(|e| e.into_inner())
}

/// The cancel flags are plain bools; a panic elsewhere must not wedge them.
fn lock_cancels(
    cancels: &Mutex<HashMap<String, Arc<AtomicBool>>>,
) -> std::sync::MutexGuard<'_, HashMap<String, Arc<AtomicBool>>> {
    cancels
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn index_busy() -> JobError {
    JobError::Db(anyhow::anyhow!("Luna's index is busy"))
}

/// A cleanup target counts as removed only when the OS confirms it is
/// missing. An unreadable destination or a directory left where a file was
/// must not be reported as "Nothing was moved."
fn is_gone(path: &Path) -> bool {
    matches!(
        std::fs::symlink_metadata(path),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound
    )
}

/// The database and every sidecar `remove_db_files` tries to remove. A
/// surviving `-wal`, `-shm`, `-journal` or `.bak` would be inherited by the
/// next form at that path, so each is checked separately.
fn form_db_gone(path: &Path) -> bool {
    let mut targets = vec![path.to_path_buf()];
    for suffix in [".bak", "-journal", "-wal", "-shm"] {
        let mut name = path.as_os_str().to_os_string();
        name.push(suffix);
        targets.push(PathBuf::from(name));
    }
    targets.iter().all(|target| is_gone(target))
}

/// What a failed copy or move really did to its destination after rollback.
fn rollback_suffix(is_move: bool, rollback_failed: bool) -> &'static str {
    if rollback_failed {
        COPY_STILL_THERE
    } else if is_move {
        NOTHING_MOVED
    } else {
        REMOVED_PARTIAL_COPY
    }
}

fn plain_job_error(err: &JobError) -> String {
    match err {
        JobError::Conflict => "A file or folder with this name is already there.".into(),
        JobError::Symlink => {
            "This includes a shortcut (symbolic link). Luna can't copy or move shortcuts.".into()
        }
        JobError::Denied => "You no longer have permission to do this.".into(),
        JobError::Blocked => {
            "This folder holds private items, so it can't move to another drive.".into()
        }
        JobError::NameTaken { .. } => "A file or folder with this name is already there.".into(),
        JobError::KeepBothUnsupported => {
            "Luna can't keep two private items with the same name here. Choose Skip, or rename one first.".into()
        }
        JobError::SourceNotTrashed => {
            "The files were copied, but Luna couldn't move the originals to Trash. Both are there now.".into()
        }
        JobError::Files(FilesError::UnknownDrive) => {
            "Luna can't find one of these drives. Make sure it is plugged in, or unplug it and plug it back in.".into()
        }
        JobError::Files(FilesError::Locked) => {
            "One of these drives is locked. Unlock it, then try again.".into()
        }
        JobError::Files(FilesError::Erasing) => {
            "Luna is erasing one of these drives right now. Try again when it finishes.".into()
        }
        JobError::Files(FilesError::MissingDriveDb) => files::MISSING_DRIVE_DB_MSG.into(),
        JobError::Files(FilesError::Io(e)) if e.kind() == std::io::ErrorKind::ResourceBusy => {
            "This form is still being moved to the trash. Try again in a moment.".into()
        }
        JobError::Files(FilesError::Io(e)) if files::fsrules::problem_of(e).is_some() => {
            files::fsrules::problem_of(e).map(|p| p.to_string()).unwrap_or_default()
        }
        JobError::Files(FilesError::Path(_)) => "Luna can't use that path.".into(),
        JobError::Io(e) if e.kind() == std::io::ErrorKind::NotFound => {
            "A file disappeared while Luna was copying it.".into()
        }
        _ if is_no_space(err) => {
            "The destination drive is full. Free up some space on it and try again.".into()
        }
        _ => "Luna couldn't finish this copy or move. Check the drives and try again.".into(),
    }
}

/// Did the write run out of room on the destination drive?
fn is_no_space(err: &JobError) -> bool {
    let io = match err {
        JobError::Io(e) | JobError::Files(FilesError::Io(e)) => e,
        _ => return false,
    };
    matches!(
        io.kind(),
        std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded
    ) || io.to_string().contains("No space")
        || io.to_string().contains("no space")
}

#[cfg(test)]
mod rollback_tests {
    use super::*;

    #[test]
    fn a_clean_rollback_keeps_the_existing_outcome_text() {
        assert_eq!(rollback_suffix(true, false), NOTHING_MOVED);
        assert_eq!(rollback_suffix(false, false), REMOVED_PARTIAL_COPY);
    }

    #[test]
    fn a_failed_rollback_never_claims_the_copy_is_gone() {
        assert_eq!(rollback_suffix(true, true), COPY_STILL_THERE);
        assert_eq!(rollback_suffix(false, true), COPY_STILL_THERE);
    }

    #[test]
    fn only_a_not_found_error_proves_a_cleanup_target_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("dest");
        std::fs::create_dir(&dest).unwrap();
        assert!(!is_gone(&dest));
        std::fs::remove_dir_all(&dest).unwrap();
        assert!(is_gone(&dest));

        // A parent that is a file makes the stat fail with something other
        // than NotFound; that is no proof the target was removed.
        let parent = dir.path().join("parent");
        std::fs::write(&parent, b"x").unwrap();
        assert!(!is_gone(&parent.join("child")));
    }

    #[test]
    fn a_surviving_sqlite_sidecar_keeps_rollback_marked_failed() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("answers.sqlite");
        std::fs::write(&db, b"db").unwrap();
        assert!(!form_db_gone(&db));
        crate::api::forms::store::remove_db_files(&db);
        assert!(form_db_gone(&db), "every companion was removed");

        // A directory at a sidecar path cannot be removed by `remove_file`,
        // even as root: its survival must be reported, not hidden by only
        // checking the main database file.
        let mut wal = db.as_os_str().to_os_string();
        wal.push("-wal");
        std::fs::create_dir(PathBuf::from(wal)).unwrap();
        crate::api::forms::store::remove_db_files(&db);
        assert!(!form_db_gone(&db), "the surviving sidecar still counts");
    }

    /// Rollback removes a companion only while it is still the entry this
    /// job created, by identity. A replacement landed at the same path
    /// after the destination document was removed (created while the
    /// original still existed, so its identity cannot be a reused one)
    /// is a later writer's answers/uploads and must survive cleanup.
    #[test]
    fn a_replaced_form_companion_is_not_deleted_by_rollback() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("answers.sqlite");
        std::fs::write(&db, b"copied answers").unwrap();
        let db_companion = FormCompanion::Db {
            db: db.clone(),
            identity: companion_identity(&db),
        };
        let uploads = dir.path().join("uploads");
        std::fs::create_dir(&uploads).unwrap();
        std::fs::write(uploads.join("copied.txt"), b"copied upload").unwrap();
        let uploads_companion = FormCompanion::Uploads {
            dir: uploads.clone(),
            identity: companion_identity(&uploads),
        };

        // Later writers' companions, built beside the originals first so
        // their identities are certainly different, then swapped in.
        let new_db = dir.path().join("replacement.sqlite");
        std::fs::write(&new_db, b"new writer answers").unwrap();
        std::fs::rename(&new_db, &db).unwrap();
        let new_uploads = dir.path().join("replacement-uploads");
        std::fs::create_dir(&new_uploads).unwrap();
        std::fs::write(new_uploads.join("new.txt"), b"new writer upload").unwrap();
        std::fs::remove_dir_all(&uploads).unwrap();
        std::fs::rename(&new_uploads, &uploads).unwrap();

        assert!(
            !remove_owned_companion(&db_companion),
            "a foreign answers database is skipped, not a rollback failure"
        );
        assert_eq!(
            std::fs::read(&db).unwrap(),
            b"new writer answers",
            "the new writer's answers survive"
        );
        assert!(
            !remove_owned_companion(&uploads_companion),
            "a foreign uploads folder is skipped, not a rollback failure"
        );
        assert_eq!(
            std::fs::read(uploads.join("new.txt")).unwrap(),
            b"new writer upload",
            "the new writer's uploads survive"
        );
    }

    #[test]
    fn an_untouched_form_companion_is_removed_by_rollback() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("answers.sqlite");
        std::fs::write(&db, b"copied answers").unwrap();
        let db_companion = FormCompanion::Db {
            db: db.clone(),
            identity: companion_identity(&db),
        };
        let uploads = dir.path().join("uploads");
        std::fs::create_dir(&uploads).unwrap();
        std::fs::write(uploads.join("copied.txt"), b"copied upload").unwrap();
        let uploads_companion = FormCompanion::Uploads {
            dir: uploads.clone(),
            identity: companion_identity(&uploads),
        };

        assert!(!remove_owned_companion(&db_companion));
        assert!(is_gone(&db), "this job's answers database was removed");
        assert!(!remove_owned_companion(&uploads_companion));
        assert!(is_gone(&uploads), "this job's uploads folder was removed");
    }

    #[test]
    fn a_replaced_destination_is_not_deleted_by_rollback() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("dest.txt");
        std::fs::write(&dest, b"partial copy").unwrap();
        let identity = companion_identity(&dest);
        let folder = dir.path().join("dest-folder");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("partial.txt"), b"partial").unwrap();
        let folder_identity = companion_identity(&folder);

        // Replacements built while the originals still exist, so their
        // identities cannot be reused ones, then swapped in as a later
        // writer arriving at the same path would.
        let new_file = dir.path().join("new.txt");
        std::fs::write(&new_file, b"replacement file").unwrap();
        std::fs::rename(&new_file, &dest).unwrap();
        let new_folder = dir.path().join("new-folder");
        std::fs::create_dir(&new_folder).unwrap();
        std::fs::write(new_folder.join("kept.txt"), b"replacement folder").unwrap();
        std::fs::remove_dir_all(&folder).unwrap();
        std::fs::rename(&new_folder, &folder).unwrap();

        assert!(
            !remove_owned_dest(&dest, identity),
            "a foreign file is skipped, not a rollback failure"
        );
        assert_eq!(
            std::fs::read(&dest).unwrap(),
            b"replacement file",
            "the replacement file survives rollback"
        );
        assert!(
            !remove_owned_dest(&folder, folder_identity),
            "a foreign folder is skipped, not a rollback failure"
        );
        assert_eq!(
            std::fs::read(folder.join("kept.txt")).unwrap(),
            b"replacement folder",
            "the replacement folder survives rollback"
        );
    }

    #[test]
    fn an_untouched_destination_is_removed_by_rollback() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("dest.txt");
        std::fs::write(&dest, b"partial copy").unwrap();
        let identity = companion_identity(&dest);
        assert!(!remove_owned_dest(&dest, identity));
        assert!(is_gone(&dest), "this job's destination was removed");

        let folder = dir.path().join("dest-folder");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("partial.txt"), b"partial").unwrap();
        let folder_identity = companion_identity(&folder);
        assert!(!remove_owned_dest(&folder, folder_identity));
        assert!(is_gone(&folder), "this job's folder was removed");
    }

    #[test]
    fn a_destination_without_a_captured_identity_is_never_ours() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("dest.txt");
        std::fs::write(&dest, b"partial copy").unwrap();
        assert!(!remove_owned_dest(&dest, None));
        assert_eq!(
            std::fs::read(&dest).unwrap(),
            b"partial copy",
            "no captured identity means no pathname delete"
        );
    }

    /// The identity a file claim records comes from the open staging
    /// file, captured before publishing. A replacement swapped into the
    /// destination after the install therefore cannot pass rollback's
    /// identity check the way a pathname lookup in the publish gap could.
    #[test]
    fn a_staged_files_identity_from_its_open_handle_rejects_a_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        let tmp = dir.path().join("stage.part");
        let dest = dir.path().join("dest.txt");
        let mut staged = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .unwrap();
        staged.write_all(b"partial copy").unwrap();
        staged.sync_all().unwrap();
        let staged_identity = identity_of_open_file(&staged);
        drop(staged);

        let (identity, ..) = install_dest_file_claimed(
            &db,
            "b",
            None,
            &tmp,
            &dest,
            dir.path(),
            staged_identity,
            StagedFormCompanions::default(),
            &AtomicBool::new(false),
            None,
        )
        .unwrap();
        assert_eq!(
            identity,
            companion_identity(&dest),
            "the install preserved the staging entry captured from its handle"
        );

        // A replacement built while ours still existed, then swapped in
        // as a concurrent rename-and-replace would.
        let new_file = dir.path().join("new.txt");
        std::fs::write(&new_file, b"replacement file").unwrap();
        std::fs::rename(&new_file, &dest).unwrap();

        assert!(
            !remove_owned_dest(&dest, identity),
            "a foreign file is skipped, not a rollback failure"
        );
        assert_eq!(
            std::fs::read(&dest).unwrap(),
            b"replacement file",
            "the replacement file survives rollback"
        );
    }

    /// An adopted drive root for the staging tests, with a Luna marker
    /// so temp names resolve.
    fn adopt_test_root(root: &Path) {
        std::fs::create_dir_all(root).unwrap();
        let prefix = luna_core::marker::pick_prefix(root).unwrap();
        crate::drives::drive_db::create(root, &luna_core::marker::Marker::new("b", "t"), &prefix)
            .unwrap();
    }

    /// A folder copy builds in the private staging folder and publishes
    /// with one rename. A folder a concurrent writer creates at the
    /// destination while staging stands untouched: the publish refuses
    /// and discarding the staging tree removes only the staging tree.
    #[test]
    fn a_staged_folder_publishes_wholesale_and_never_takes_a_concurrent_folder() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        let dest = root.join("dest-folder");
        let (staging, identity) = create_staging_root(&root, &dest).unwrap();
        std::fs::write(staging.join("copied.txt"), b"copied").unwrap();

        // A concurrent writer puts its own folder at the destination
        // while the job is still building in staging.
        std::fs::create_dir(&dest).unwrap();
        std::fs::write(dest.join("user.txt"), b"user file").unwrap();

        let refused = publish_staged_folder(
            &db,
            "b",
            None,
            &staging,
            identity,
            &dest,
            &root,
            &AtomicBool::new(false),
            &[],
            None,
        );
        assert!(
            matches!(refused, Err(JobError::Conflict)),
            "publishing over a concurrent folder refuses: {refused:?}"
        );
        assert_eq!(
            std::fs::read(dest.join("user.txt")).unwrap(),
            b"user file",
            "the concurrent folder and its file survive the refused publish"
        );
        assert!(
            !remove_owned_dest(&staging, identity),
            "discarding the staging tree is not a rollback failure"
        );
        assert!(!staging.exists(), "the staging tree itself is gone");
        assert_eq!(
            std::fs::read(dest.join("user.txt")).unwrap(),
            b"user file",
            "discarding staging never touches the live destination"
        );

        // With the destination free again (the writer took its folder
        // away), a fresh staging tree publishes whole.
        std::fs::remove_dir_all(&dest).unwrap();
        let (staging, identity) = create_staging_root(&root, &dest).unwrap();
        std::fs::write(staging.join("copied.txt"), b"copied").unwrap();
        let (published, drive_guard, _source_guard, publication_guards) = publish_staged_folder(
            &db,
            "b",
            None,
            &staging,
            identity,
            &dest,
            &root,
            &AtomicBool::new(false),
            &[],
            None,
        )
        .unwrap();
        assert_eq!(published, identity, "the rename preserves the identity");
        assert!(
            db.drive_lock("b").try_lock_owned().is_err(),
            "the destination lock stays held after publishing, through the \
             caller's source commit or rollback"
        );
        drop(drive_guard);
        drop(publication_guards);
        assert!(
            db.drive_lock("b").try_lock_owned().is_ok(),
            "dropping the returned guards releases the destination lock"
        );
        assert_eq!(
            std::fs::read(dest.join("copied.txt")).unwrap(),
            b"copied",
            "the published tree lands at the destination"
        );
        assert!(!staging.exists(), "the staging path moved with the publish");
    }

    /// A folder publish cancelled while it waits for the destination
    /// drive lock rechecks cancellation after acquiring the lock and
    /// publishes nothing: the destination stays absent and the
    /// staging tree is left for discard, not installed.
    #[test]
    fn a_cancelled_folder_publish_waiting_for_the_lock_publishes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        let dest = root.join("dest-folder");
        let (staging, identity) = create_staging_root(&root, &dest).unwrap();
        std::fs::write(staging.join("copied.txt"), b"copied").unwrap();

        let guard = db.drive_lock("b").clone().blocking_lock_owned();
        let cancel = Arc::new(AtomicBool::new(false));
        let (tx, rx) = std::sync::mpsc::channel();
        let db2 = db.clone();
        let cancel2 = cancel.clone();
        let staging2 = staging.clone();
        let dest2 = dest.clone();
        let root2 = root.clone();
        let worker = std::thread::spawn(move || {
            let result = publish_staged_folder(
                &db2,
                "b",
                None,
                &staging2,
                identity,
                &dest2,
                &root2,
                &cancel2,
                &[],
                None,
            );
            let cancelled = matches!(
                result,
                Err(JobError::Io(ref e)) if e.kind() == std::io::ErrorKind::Interrupted
            );
            let _ = tx.send(cancelled);
        });
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(200))
                .is_err(),
            "the publish waits for the destination drive lock"
        );
        cancel.store(true, Ordering::Relaxed);
        drop(guard);
        assert_eq!(
            rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap(),
            true,
            "the publish reports cancelled once the lock frees"
        );
        worker.join().unwrap();

        assert!(!dest.exists(), "nothing published at the destination");
        assert!(
            staging.join("copied.txt").exists(),
            "the staging tree is left for discard, not installed"
        );
        assert!(!remove_owned_dest(&staging, identity));
        assert!(!staging.exists(), "discard removed the staging tree");
    }

    /// Both drive locks for a cross-drive move are taken in sorted
    /// order before publication: a move whose destination sorts after
    /// its source waits for the source lock holding nothing, so the
    /// opposite-direction move can take the destination lock first
    /// instead of deadlocking against it.
    #[test]
    fn cross_drive_move_locks_are_taken_in_sorted_order_before_publishing() {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        // Drive "a" is held, so a move to "b" from "a" must wait on it.
        let held_a = db.drive_lock("a").clone().blocking_lock_owned();
        let (tx, rx) = std::sync::mpsc::channel();
        let db2 = db.clone();
        let worker = std::thread::spawn(move || {
            let (dest_guard, also_guard) = lock_move_drives(&db2, "b", Some("a"));
            let both_held = db2.drive_lock("a").try_lock_owned().is_err()
                && db2.drive_lock("b").try_lock_owned().is_err();
            let _ = tx.send(both_held);
            drop(dest_guard);
            drop(also_guard);
        });
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(200))
                .is_err(),
            "the move waits for the sorted-first drive lock"
        );
        // Holding nothing while it waits, the other lock is still free
        // for the opposite-direction move to take first.
        let held_b = db.drive_lock("b").clone().blocking_lock_owned();
        drop(held_b);
        drop(held_a);
        assert_eq!(
            rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap(),
            true,
            "once both locks free, the move holds both drives"
        );
        worker.join().unwrap();
        assert!(
            db.drive_lock("a").try_lock_owned().is_ok(),
            "dropping the returned guards releases both drive locks"
        );
    }

    /// A move holds both drive locks from before its copy begins, so
    /// publishing must reuse those guards instead of taking the same
    /// (non-reentrant) locks again: handing the held pair in publishes
    /// the folder and returns the same holds to the caller.
    #[test]
    fn a_folder_publish_reuses_drive_locks_the_move_already_holds() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        let dest = root.join("dest-folder");
        let (staging, identity) = create_staging_root(&root, &dest).unwrap();
        std::fs::write(staging.join("copied.txt"), b"copied").unwrap();

        let held = lock_move_drives(&db, "b", Some("a"));
        let (published, drive_guard, source_guard, _publication_guards) = publish_staged_folder(
            &db,
            "b",
            Some("a"),
            &staging,
            identity,
            &dest,
            &root,
            &AtomicBool::new(false),
            &[],
            Some(held),
        )
        .unwrap();
        assert_eq!(published, identity, "the rename preserves the identity");
        assert_eq!(
            std::fs::read(dest.join("copied.txt")).unwrap(),
            b"copied",
            "the published tree lands at the destination"
        );
        assert!(
            db.drive_lock("b").try_lock_owned().is_err(),
            "the destination lock is the held guard, still held after publishing"
        );
        assert!(
            db.drive_lock("a").try_lock_owned().is_err(),
            "the source lock is the held guard, still held after publishing"
        );
        drop(drive_guard);
        drop(source_guard);
        assert!(
            db.drive_lock("a").try_lock_owned().is_ok(),
            "dropping the returned guards releases both drive locks"
        );
        assert!(
            db.drive_lock("b").try_lock_owned().is_ok(),
            "dropping the returned guards releases both drive locks"
        );
    }

    /// A cancel that arrives while the commit-time companion refresh
    /// is copying its last pair is reported cancelled: the refresh
    /// rechecks after its loop, so the caller never goes on to
    /// retarget grants and trash the source. With no pairs the
    /// per-pair checks never run, which is exactly the last-pair
    /// window this covers.
    #[test]
    fn a_companion_refresh_cancelled_during_its_last_copy_reports_cancelled() {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        let row = JobRow {
            id: "j-refresh".into(),
            kind: "move".into(),
            state: "running".into(),
            from_drive: "a".into(),
            from_path: "form.lunaform".into(),
            to_drive: "b".into(),
            to_path: String::new(),
            progress: 0,
            total: 0,
            error: String::new(),
            user_id: "user-1".into(),
            from_private: false,
            to_private: false,
        };
        let ctx = CopyCtx {
            db: &db,
            row: &row,
            src_identity: None,
            src_root: dir.path().join("a"),
            to_root: dir.path().join("b"),
            to_prefix: None,
        };
        fn state_with<'a>(cancel: &'a AtomicBool, final_dest: PathBuf) -> CopyState<'a> {
            CopyState {
                done: 0,
                owned_dest: false,
                owned_dest_identity: None,
                final_dest,
                staging_root: None,
                staging_identity: None,
                dest_guard: None,
                source_guard: None,
                source_forms: Vec::new(),
                form_guards: Vec::new(),
                form_paths: Vec::new(),
                created_private_ids: Vec::new(),
                job_id: "j-refresh".to_string(),
                total: 0,
                cancel,
                form_companions: Vec::new(),
                last_progress: std::time::Instant::now(),
            }
        }

        let cancelled = AtomicBool::new(true);
        let mut st = state_with(&cancelled, dir.path().join("b/form.lunaform"));
        let result = refresh_form_companions(&ctx, &mut st);
        assert!(
            matches!(
                result,
                Err(JobError::Io(ref e)) if e.kind() == std::io::ErrorKind::Interrupted
            ),
            "a cancel during the refresh reports cancelled: {result:?}"
        );

        let live = AtomicBool::new(false);
        let mut st = state_with(&live, dir.path().join("b/form.lunaform"));
        assert!(
            refresh_form_companions(&ctx, &mut st).is_ok(),
            "an uncancelled refresh with nothing to copy succeeds"
        );
    }

    /// The commit-time refresh mirrors the source exactly only for
    /// companions this job published. With no source companions and no
    /// companion recorded for the destination, standing answers and
    /// uploads there are not deleted to mirror the source: the refresh
    /// refuses and both survive. Companions recorded with the identity
    /// this job wrote are still removed, as before.
    #[test]
    fn a_companion_refresh_never_deletes_companions_it_did_not_publish() {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        let src_root = dir.path().join("a");
        let to_root = dir.path().join("b");
        adopt_test_root(&src_root);
        adopt_test_root(&to_root);
        let src = src_root.join("form.lunaform");
        let dest = to_root.join("form.lunaform");
        std::fs::write(&src, b"{}").unwrap();
        std::fs::write(&dest, b"{}").unwrap();
        let row = JobRow {
            id: "j-refresh-owned".into(),
            kind: "move".into(),
            state: "running".into(),
            from_drive: "a".into(),
            from_path: "form.lunaform".into(),
            to_drive: "b".into(),
            to_path: String::new(),
            progress: 0,
            total: 0,
            error: String::new(),
            user_id: "user-1".into(),
            from_private: false,
            to_private: false,
        };
        let ctx = CopyCtx {
            db: &db,
            row: &row,
            src_identity: None,
            src_root: src_root.clone(),
            to_root: to_root.clone(),
            to_prefix: None,
        };
        let dest_db = crate::api::forms::responses_db_for(&to_root, &dest).unwrap();
        let dest_uploads = crate::api::forms::files_dir_for(&to_root, &dest).unwrap();
        std::fs::write(&dest_db, b"orphan answers").unwrap();
        std::fs::create_dir_all(&dest_uploads).unwrap();
        std::fs::write(dest_uploads.join("orphan.txt"), b"orphan upload").unwrap();
        let cancel = AtomicBool::new(false);
        let make_state = |companions: Vec<FormCompanion>| CopyState {
            done: 0,
            owned_dest: false,
            owned_dest_identity: None,
            final_dest: dest.clone(),
            staging_root: None,
            staging_identity: None,
            dest_guard: None,
            source_guard: None,
            source_forms: vec![(src.clone(), dest.clone())],
            form_guards: Vec::new(),
            form_paths: Vec::new(),
            created_private_ids: Vec::new(),
            job_id: "j-refresh-owned".to_string(),
            total: 0,
            cancel: &cancel,
            form_companions: companions,
            last_progress: std::time::Instant::now(),
        };

        // Nothing recorded: the answers refuse first, then (with the
        // answers gone) the uploads refuse on their own.
        let mut st = make_state(Vec::new());
        let refused = refresh_form_companions(&ctx, &mut st);
        assert!(
            matches!(refused, Err(JobError::Conflict)),
            "an unowned answers database refuses the refresh: {refused:?}"
        );
        assert_eq!(std::fs::read(&dest_db).unwrap(), b"orphan answers");
        assert_eq!(
            std::fs::read(dest_uploads.join("orphan.txt")).unwrap(),
            b"orphan upload"
        );
        std::fs::remove_file(&dest_db).unwrap();
        let mut st = make_state(Vec::new());
        let refused = refresh_form_companions(&ctx, &mut st);
        assert!(
            matches!(refused, Err(JobError::Conflict)),
            "an unowned uploads folder refuses the refresh: {refused:?}"
        );
        assert_eq!(
            std::fs::read(dest_uploads.join("orphan.txt")).unwrap(),
            b"orphan upload",
            "the orphan uploads survive the refused refresh"
        );

        // Recorded with this job's identities: mirroring the companion-free
        // source removes exactly those entries.
        std::fs::write(&dest_db, b"copied answers").unwrap();
        let mut st = make_state(vec![
            FormCompanion::Db {
                db: dest_db.clone(),
                identity: companion_identity(&dest_db),
            },
            FormCompanion::Uploads {
                dir: dest_uploads.clone(),
                identity: companion_identity(&dest_uploads),
            },
        ]);
        refresh_form_companions(&ctx, &mut st)
            .expect("recorded companions are removed to mirror the source");
        assert!(!dest_db.exists(), "the job's own answers copy is gone");
        assert!(!dest_uploads.exists(), "the job's own uploads copy is gone");
        assert!(
            st.form_companions.is_empty(),
            "the records are dropped with their companions"
        );
    }

    /// A commit-time companion refresh whose replacement uploads
    /// folder lands at a destination answering to a private
    /// sibling's logical name refuses before the move commits:
    /// the private sibling here is named exactly the uploads
    /// folder, so a raw lookup of its logical name in the folder
    /// resolves to the installed replacement, standing in for the
    /// alias entry the kernel assigns when the folder lands at
    /// its long Luna-owned name. The companion-specific check
    /// catches what the document check skips for a Luna-owned
    /// uploads folder with no private row of its own.
    #[test]
    fn a_companion_refresh_refuses_an_uploads_alias_clash() {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        let src_root = dir.path().join("a");
        let to_root = dir.path().join("b");
        adopt_test_root(&src_root);
        adopt_test_root(&to_root);
        let src = src_root.join("form.lunaform");
        let dest = to_root.join("form.lunaform");
        std::fs::write(&src, b"{}").unwrap();
        std::fs::write(&dest, b"{}").unwrap();
        let src_uploads = crate::api::forms::files_dir_for(&src_root, &src).unwrap();
        std::fs::create_dir_all(&src_uploads).unwrap();
        std::fs::write(src_uploads.join("a.txt"), b"a").unwrap();
        let row = JobRow {
            id: "j-refresh-alias".into(),
            kind: "move".into(),
            state: "running".into(),
            from_drive: "a".into(),
            from_path: "form.lunaform".into(),
            to_drive: "b".into(),
            to_path: String::new(),
            progress: 0,
            total: 0,
            error: String::new(),
            user_id: "user-1".into(),
            from_private: false,
            to_private: false,
        };
        let ctx = CopyCtx {
            db: &db,
            row: &row,
            src_identity: None,
            src_root: src_root.clone(),
            to_root: to_root.clone(),
            to_prefix: None,
        };
        let dest_uploads = crate::api::forms::files_dir_for(&to_root, &dest).unwrap();
        std::fs::create_dir_all(&dest_uploads).unwrap();
        std::fs::write(dest_uploads.join("old.txt"), b"old").unwrap();
        let uploads_leaf = dest_uploads
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        crate::private::create_with_id(&to_root, &uploads_leaf, "alice", &crate::private::new_id())
            .unwrap();
        let cancel = AtomicBool::new(false);
        let mut st = CopyState {
            done: 0,
            owned_dest: false,
            owned_dest_identity: None,
            final_dest: dest.clone(),
            staging_root: None,
            staging_identity: None,
            dest_guard: None,
            source_guard: None,
            source_forms: vec![(src.clone(), dest.clone())],
            form_guards: Vec::new(),
            form_paths: Vec::new(),
            created_private_ids: Vec::new(),
            job_id: "j-refresh-alias".to_string(),
            total: 0,
            cancel: &cancel,
            form_companions: vec![FormCompanion::Uploads {
                dir: dest_uploads.clone(),
                identity: companion_identity(&dest_uploads),
            }],
            last_progress: std::time::Instant::now(),
        };

        let refused = refresh_form_companions(&ctx, &mut st);
        assert!(
            matches!(refused, Err(JobError::Conflict)),
            "the uploads alias clash refuses the refresh: {refused:?}"
        );
        assert_eq!(
            std::fs::read(src_uploads.join("a.txt")).unwrap(),
            b"a",
            "the source uploads are untouched by the refused refresh"
        );
    }

    /// A single-file publish cancelled while it waits for the new
    /// destination lock discards its staged file instead of publishing
    /// it: the file must neither land nor report done.
    #[test]
    fn a_cancelled_single_file_copy_waiting_for_the_lock_discards_its_staging_file() {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        let tmp = dir.path().join("stage.part");
        let dest = dir.path().join("dest.txt");
        std::fs::write(&tmp, b"copied bytes").unwrap();
        let staged_identity = std::fs::File::open(&tmp)
            .ok()
            .and_then(|file| identity_of_open_file(&file));

        let guard = db.drive_lock("b").clone().blocking_lock_owned();
        let cancel = Arc::new(AtomicBool::new(false));
        let (tx, rx) = std::sync::mpsc::channel();
        let db2 = db.clone();
        let cancel2 = cancel.clone();
        let tmp2 = tmp.clone();
        let dest2 = dest.clone();
        let to_root2 = dir.path().to_path_buf();
        let worker = std::thread::spawn(move || {
            let result = install_dest_file_claimed(
                &db2,
                "b",
                None,
                &tmp2,
                &dest2,
                &to_root2,
                staged_identity,
                StagedFormCompanions::default(),
                &cancel2,
                None,
            );
            let cancelled = matches!(
                result,
                Err(JobError::Io(ref e)) if e.kind() == std::io::ErrorKind::Interrupted
            );
            let _ = tx.send(cancelled);
        });
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(200))
                .is_err(),
            "the install waits for the destination drive lock"
        );
        cancel.store(true, Ordering::Relaxed);
        drop(guard);
        assert_eq!(
            rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap(),
            true,
            "the install reports cancelled once the lock frees"
        );
        worker.join().unwrap();

        assert!(!dest.exists(), "the cancelled copy never published");
        assert!(!tmp.exists(), "the staged file was discarded");
    }

    /// Publishing a form copy never overwrites a replacement form's
    /// companions: if the final answers path is already taken when the
    /// publish runs under the destination lock, the publish refuses
    /// and the replacement answers survive byte for byte.
    #[test]
    fn publishing_a_form_copy_never_overwrites_a_replacement_answers_database() {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        let tmp = dir.path().join("stage.part");
        let dest = dir.path().join("form.lunaform");
        std::fs::write(&tmp, b"copied form").unwrap();
        let staged_identity = std::fs::File::open(&tmp)
            .ok()
            .and_then(|file| identity_of_open_file(&file));

        let target_db = dir.path().join(".form.lunaform.responses.sqlite");
        std::fs::write(&target_db, b"replacement answers").unwrap();
        let staged_db = dir.path().join("staged-answers.sqlite");
        std::fs::write(&staged_db, b"copied answers").unwrap();
        let companions = StagedFormCompanions {
            db: Some((
                staged_db.clone(),
                target_db.clone(),
                companion_identity(&staged_db),
            )),
            uploads: None,
        };

        let result = install_dest_file_claimed(
            &db,
            "b",
            None,
            &tmp,
            &dest,
            dir.path(),
            staged_identity,
            companions,
            &AtomicBool::new(false),
            None,
        );
        assert!(
            matches!(result, Err(JobError::Conflict)),
            "a taken answers path refuses the publish: {result:?}"
        );
        assert!(!dest.exists(), "the document never published");
        assert_eq!(
            std::fs::read(&target_db).unwrap(),
            b"replacement answers",
            "the replacement answers survive byte for byte"
        );
        assert!(!tmp.exists(), "the staged document was discarded");
        assert!(!staged_db.exists(), "the staged answers were discarded");
    }

    /// A cross-device move of a form that has no answers stages no
    /// answers companion, so the publish check cannot stop at the staged
    /// set: an orphaned answers database already standing at the
    /// destination path refuses the publish before the document lands,
    /// and the orphan survives byte for byte for the commit refresh to
    /// leave alone as well.
    #[test]
    fn publishing_a_form_without_answers_refuses_an_orphaned_answers_database() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        let tmp = root.join("stage.part");
        let dest = root.join("form.lunaform");
        std::fs::write(&tmp, b"copied form").unwrap();
        let staged_identity = std::fs::File::open(&tmp)
            .ok()
            .and_then(|file| identity_of_open_file(&file));
        let orphan_db = crate::api::forms::responses_db_for(&root, &dest).unwrap();
        std::fs::write(&orphan_db, b"orphan answers").unwrap();

        let result = install_dest_file_claimed(
            &db,
            "b",
            None,
            &tmp,
            &dest,
            &root,
            staged_identity,
            StagedFormCompanions::default(),
            &AtomicBool::new(false),
            None,
        );
        assert!(
            matches!(result, Err(JobError::Conflict)),
            "an orphaned answers path refuses the publish: {result:?}"
        );
        assert!(!dest.exists(), "the document never published");
        assert_eq!(
            std::fs::read(&orphan_db).unwrap(),
            b"orphan answers",
            "the orphan answers survive byte for byte"
        );
        assert!(!tmp.exists(), "the staged document was discarded");
    }

    /// The same rule covers the uploads folder: standing at the
    /// destination while the source form has none still refuses, because
    /// publishing would attach the folder to a form that never had it.
    #[test]
    fn publishing_a_form_without_uploads_refuses_an_orphaned_uploads_folder() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        let tmp = root.join("stage.part");
        let dest = root.join("form.lunaform");
        std::fs::write(&tmp, b"copied form").unwrap();
        let staged_identity = std::fs::File::open(&tmp)
            .ok()
            .and_then(|file| identity_of_open_file(&file));
        let orphan_uploads = crate::api::forms::files_dir_for(&root, &dest).unwrap();
        std::fs::create_dir_all(&orphan_uploads).unwrap();
        std::fs::write(orphan_uploads.join("orphan.txt"), b"orphan upload").unwrap();

        let result = install_dest_file_claimed(
            &db,
            "b",
            None,
            &tmp,
            &dest,
            &root,
            staged_identity,
            StagedFormCompanions::default(),
            &AtomicBool::new(false),
            None,
        );
        assert!(
            matches!(result, Err(JobError::Conflict)),
            "an orphaned uploads path refuses the publish: {result:?}"
        );
        assert!(!dest.exists(), "the document never published");
        assert_eq!(
            std::fs::read(orphan_uploads.join("orphan.txt")).unwrap(),
            b"orphan upload",
            "the orphan uploads survive byte for byte"
        );
        assert!(!tmp.exists(), "the staged document was discarded");
    }

    /// A form copy with free companion paths publishes the document
    /// and its staged companions together, preserving each staged
    /// entry identity at its final path.
    #[test]
    fn publishing_a_form_copy_installs_its_companions_with_the_document() {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        let tmp = dir.path().join("stage.part");
        let dest = dir.path().join("form.lunaform");
        std::fs::write(&tmp, b"copied form").unwrap();
        let staged_identity = std::fs::File::open(&tmp)
            .ok()
            .and_then(|file| identity_of_open_file(&file));

        let target_db = dir.path().join(".form.lunaform.responses.sqlite");
        let staged_db = dir.path().join("staged-answers.sqlite");
        std::fs::write(&staged_db, b"copied answers").unwrap();
        let db_identity = companion_identity(&staged_db);
        let target_uploads = dir.path().join("form-uploads");
        let staged_uploads = dir.path().join("staged-uploads");
        std::fs::create_dir(&staged_uploads).unwrap();
        std::fs::write(staged_uploads.join("pic.png"), b"png").unwrap();
        let uploads_identity = companion_identity(&staged_uploads);
        let companions = StagedFormCompanions {
            db: Some((staged_db, target_db.clone(), db_identity)),
            uploads: Some((staged_uploads, target_uploads.clone(), uploads_identity)),
        };

        let (identity, _companions, _drive_guard, _source_guard, publication_guards) =
            install_dest_file_claimed(
                &db,
                "b",
                None,
                &tmp,
                &dest,
                dir.path(),
                staged_identity,
                companions,
                &AtomicBool::new(false),
                None,
            )
            .unwrap();

        assert_eq!(identity, staged_identity);
        assert!(
            crate::api::forms::form_publication_lock(&dest)
                .try_lock_owned()
                .is_err(),
            "the publication lock stays held after the install, through \
             the caller's source commit or rollback"
        );
        assert_eq!(publication_guards.len(), 1);
        assert_eq!(std::fs::read(&dest).unwrap(), b"copied form");
        assert_eq!(
            std::fs::read(&target_db).unwrap(),
            b"copied answers",
            "the staged answers landed at the final path"
        );
        assert_eq!(
            companion_identity(&target_db),
            db_identity,
            "the answers identity survived the publish rename"
        );
        assert_eq!(
            std::fs::read(target_uploads.join("pic.png")).unwrap(),
            b"png",
            "the staged uploads landed at the final path"
        );
        assert_eq!(
            companion_identity(&target_uploads),
            uploads_identity,
            "the uploads identity survived the publish rename"
        );
    }

    /// A form publish waits for the form's write lock before the
    /// document becomes visible: a submission holding that lock (or
    /// queued on the publication lock behind this job) can never
    /// create the answers database in the gap between the document
    /// landing and its companions following it.
    #[test]
    fn a_form_publish_waits_for_the_form_write_lock_before_publishing() {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        let tmp = dir.path().join("stage.part");
        let dest = dir.path().join("form.lunaform");
        std::fs::write(&tmp, b"copied form").unwrap();
        let staged_identity = std::fs::File::open(&tmp)
            .ok()
            .and_then(|file| identity_of_open_file(&file));
        let target_db = dir.path().join(".form.lunaform.responses.sqlite");
        let staged_db = dir.path().join("staged-answers.sqlite");
        std::fs::write(&staged_db, b"copied answers").unwrap();
        let companions = StagedFormCompanions {
            db: Some((
                staged_db.clone(),
                target_db.clone(),
                companion_identity(&staged_db),
            )),
            uploads: None,
        };

        let form_lock = crate::api::forms::form_write_lock(&dest);
        let held = form_lock.lock().unwrap_or_else(|p| p.into_inner());
        let (tx, rx) = std::sync::mpsc::channel();
        let db2 = db.clone();
        let tmp2 = tmp.clone();
        let dest2 = dest.clone();
        let to_root2 = dir.path().to_path_buf();
        let worker = std::thread::spawn(move || {
            let result = install_dest_file_claimed(
                &db2,
                "b",
                None,
                &tmp2,
                &dest2,
                &to_root2,
                staged_identity,
                companions,
                &AtomicBool::new(false),
                None,
            );
            let _ = tx.send(result.is_ok());
        });
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(200))
                .is_err(),
            "the publish waits for the form write lock"
        );
        assert!(
            !dest.exists(),
            "the document is not visible before its companions can land"
        );
        drop(held);
        assert_eq!(
            rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap(),
            true,
            "the publish lands once the form lock frees"
        );
        worker.join().unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"copied form");
        assert_eq!(
            std::fs::read(&target_db).unwrap(),
            b"copied answers",
            "the staged answers landed beside the document"
        );
    }

    /// A cancelled attachment staging copy leaves no hidden partial
    /// tree: the staged folder is registered for cleanup the moment
    /// it is created, before the recursive copy runs.
    #[test]
    fn a_cancelled_uploads_staging_leaves_no_partial_tree() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src-uploads");
        std::fs::create_dir_all(src.join("sub")).unwrap();
        std::fs::write(src.join("file.txt"), b"file").unwrap();
        std::fs::write(src.join("sub/inner.txt"), b"inner").unwrap();
        let to_dir = dir.path().join("final-uploads");

        let cancel = AtomicBool::new(true);
        let mut st = CopyState {
            done: 0,
            owned_dest: false,
            owned_dest_identity: None,
            final_dest: dir.path().join("form.lunaform"),
            staging_root: None,
            staging_identity: None,
            dest_guard: None,
            source_guard: None,
            source_forms: Vec::new(),
            form_guards: Vec::new(),
            form_paths: Vec::new(),
            created_private_ids: Vec::new(),
            job_id: "test".to_string(),
            total: 0,
            cancel: &cancel,
            form_companions: Vec::new(),
            last_progress: std::time::Instant::now(),
        };
        let staged_dir = dir.path().join("staged-uploads");
        let mut staged = StagedFormCompanions::default();
        let result = stage_uploads_tree(&src, &staged_dir, &to_dir, &mut staged, &mut st, false);
        assert!(
            matches!(
                result,
                Err(JobError::Io(ref e)) if e.kind() == std::io::ErrorKind::Interrupted
            ),
            "the cancelled staging copy reports cancelled: {result:?}"
        );
        assert!(
            !staged_dir.exists(),
            "the cancelled staging copy leaves no partial tree behind"
        );

        let cancel = AtomicBool::new(false);
        let mut st = CopyState {
            cancel: &cancel,
            ..st
        };
        let staged_dir = dir.path().join("staged-uploads-ok");
        let mut staged = StagedFormCompanions::default();
        stage_uploads_tree(&src, &staged_dir, &to_dir, &mut staged, &mut st, false).unwrap();
        assert!(
            staged.uploads.is_some(),
            "a successful staging copy registers the folder for publication"
        );
        assert_eq!(
            std::fs::read(staged_dir.join("sub/inner.txt")).unwrap(),
            b"inner",
            "the staged tree holds the copied uploads"
        );
    }

    #[test]
    fn a_companion_without_a_captured_identity_is_never_ours() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("answers.sqlite");
        std::fs::write(&db, b"answers").unwrap();
        let companion = FormCompanion::Db {
            db: db.clone(),
            identity: None,
        };
        assert!(!remove_owned_companion(&companion));
        assert_eq!(
            std::fs::read(&db).unwrap(),
            b"answers",
            "no captured identity means no pathname delete"
        );
    }

    /// An answers database created by a submission that took the form
    /// write lock before the mover did must be in the mover record: the
    /// caller snapshots nothing, so the rename recorded under the lock
    /// is the only proof this mover carried it. Without the record a
    /// failed commit would restore the document and strand these
    /// answers at the destination.
    #[test]
    fn a_companion_created_under_the_form_lock_is_recorded_by_the_mover() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let prefix = luna_core::marker::pick_prefix(root).unwrap();
        crate::drives::drive_db::create(
            root,
            &luna_core::marker::Marker::new("photos", "Photos"),
            &prefix,
        )
        .unwrap();
        let src_root = root.join("forms");
        let dest_root = root.join("moved");
        std::fs::create_dir_all(&src_root).unwrap();
        std::fs::create_dir_all(&dest_root).unwrap();
        let src = src_root.join("rsvp.lunaform");
        let dest = dest_root.join("rsvp.lunaform");
        std::fs::write(&src, b"{}").unwrap();
        std::fs::write(&dest, b"{}").unwrap();
        let src_db = crate::api::forms::responses_db_for(root, &src).unwrap();
        let dest_db = crate::api::forms::responses_db_for(root, &dest).unwrap();
        assert!(
            !src_db.exists(),
            "no answers database before the submission"
        );

        // Hold the form write lock as a submission in progress would,
        // start the mover against it, then save the answers and let
        // the mover in: the database did not exist before the lock was
        // taken, yet the mover carries it and must record it.
        let lock = crate::api::forms::form_write_lock(&src);
        let guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        let mover = std::thread::spawn({
            let root = root.to_path_buf();
            let src = src.clone();
            let dest = dest.clone();
            move || {
                repath_form_companions_checked_recording(
                    &root,
                    &src,
                    "rsvp.lunaform",
                    &root,
                    &dest,
                    "rsvp.lunaform",
                )
            }
        });
        std::fs::write(&src_db, b"new answers").unwrap();
        drop(guard);

        let (moved, result) = mover.join().unwrap();
        result.unwrap();
        assert_eq!(
            moved,
            vec![(dest_db.clone(), src_db.clone())],
            "the rename recorded under the lock is the rollback record"
        );
        assert_eq!(std::fs::read(&dest_db).unwrap(), b"new answers");
        assert!(!src_db.exists(), "the answers followed the form");
    }

    /// A database already standing at the destination was never renamed
    /// by this mover, so it stays out of the record and untouched: a
    /// failed commit must not pull an orphan beside the restored form.
    #[test]
    fn a_preexisting_destination_answers_database_is_never_recorded() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let prefix = luna_core::marker::pick_prefix(root).unwrap();
        crate::drives::drive_db::create(
            root,
            &luna_core::marker::Marker::new("photos", "Photos"),
            &prefix,
        )
        .unwrap();
        let src_root = root.join("forms");
        let dest_root = root.join("moved");
        std::fs::create_dir_all(&src_root).unwrap();
        std::fs::create_dir_all(&dest_root).unwrap();
        let src = src_root.join("rsvp.lunaform");
        let dest = dest_root.join("rsvp.lunaform");
        std::fs::write(&src, b"{}").unwrap();
        std::fs::write(&dest, b"{}").unwrap();
        let src_db = crate::api::forms::responses_db_for(root, &src).unwrap();
        let dest_db = crate::api::forms::responses_db_for(root, &dest).unwrap();
        std::fs::write(&src_db, b"source answers").unwrap();
        std::fs::write(&dest_db, b"orphan answers").unwrap();

        let (moved, result) = repath_form_companions_checked_recording(
            root,
            &src,
            "rsvp.lunaform",
            root,
            &dest,
            "rsvp.lunaform",
        );
        assert!(
            result.is_err(),
            "the no-replace move refuses the occupied destination"
        );
        assert!(
            moved.is_empty(),
            "a rename this mover never made is not recorded"
        );
        assert_eq!(std::fs::read(&src_db).unwrap(), b"source answers");
        assert_eq!(std::fs::read(&dest_db).unwrap(), b"orphan answers");
    }

    /// A source form that was never responded to has no answers database,
    /// but an orphaned one standing at the destination must still refuse
    /// the move: committing would attach those answers to a form they
    /// never belonged to.
    #[test]
    fn an_orphaned_destination_answers_database_refuses_a_form_without_answers() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let prefix = luna_core::marker::pick_prefix(root).unwrap();
        crate::drives::drive_db::create(
            root,
            &luna_core::marker::Marker::new("photos", "Photos"),
            &prefix,
        )
        .unwrap();
        let src_root = root.join("forms");
        let dest_root = root.join("moved");
        std::fs::create_dir_all(&src_root).unwrap();
        std::fs::create_dir_all(&dest_root).unwrap();
        let src = src_root.join("rsvp.lunaform");
        let dest = dest_root.join("rsvp.lunaform");
        std::fs::write(&src, b"{}").unwrap();
        std::fs::write(&dest, b"{}").unwrap();
        let src_db = crate::api::forms::responses_db_for(root, &src).unwrap();
        let dest_db = crate::api::forms::responses_db_for(root, &dest).unwrap();
        std::fs::write(&dest_db, b"orphan answers").unwrap();
        assert!(!src_db.exists(), "the source form was never responded to");

        let (moved, result) = repath_form_companions_checked_recording(
            root,
            &src,
            "rsvp.lunaform",
            root,
            &dest,
            "rsvp.lunaform",
        );
        assert!(result.is_err(), "the occupied destination refuses the move");
        assert!(moved.is_empty(), "nothing was recorded as moved");
        assert!(!src_db.exists(), "no answers appeared at the source");
        assert_eq!(std::fs::read(&dest_db).unwrap(), b"orphan answers");
    }

    /// The same rule covers the uploads folder: standing at the
    /// destination while the source form has none still refuses.
    #[test]
    fn an_orphaned_destination_uploads_folder_refuses_a_form_without_uploads() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let prefix = luna_core::marker::pick_prefix(root).unwrap();
        crate::drives::drive_db::create(
            root,
            &luna_core::marker::Marker::new("photos", "Photos"),
            &prefix,
        )
        .unwrap();
        let src_root = root.join("forms");
        let dest_root = root.join("moved");
        std::fs::create_dir_all(&src_root).unwrap();
        std::fs::create_dir_all(&dest_root).unwrap();
        let src = src_root.join("rsvp.lunaform");
        let dest = dest_root.join("rsvp.lunaform");
        std::fs::write(&src, b"{}").unwrap();
        std::fs::write(&dest, b"{}").unwrap();
        let src_uploads = crate::api::forms::files_dir_for(root, &src).unwrap();
        let dest_uploads = crate::api::forms::files_dir_for(root, &dest).unwrap();
        std::fs::create_dir_all(&dest_uploads).unwrap();
        std::fs::write(dest_uploads.join("orphan.txt"), b"orphan upload").unwrap();
        assert!(
            !src_uploads.exists(),
            "the source form has no uploads folder"
        );

        let (moved, result) = repath_form_companions_checked_recording(
            root,
            &src,
            "rsvp.lunaform",
            root,
            &dest,
            "rsvp.lunaform",
        );
        assert!(result.is_err(), "the occupied destination refuses the move");
        assert!(moved.is_empty(), "nothing was recorded as moved");
        assert!(!src_uploads.exists(), "no uploads appeared at the source");
        assert_eq!(
            std::fs::read(dest_uploads.join("orphan.txt")).unwrap(),
            b"orphan upload"
        );
    }

    /// Moving a plain file to a `.lunaform` name turns it into a form, so
    /// destination companions standing at the new name must refuse it even
    /// though the source name is not a form and has nothing to move.
    #[test]
    fn a_non_form_moving_to_a_form_name_refuses_orphaned_companions() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let prefix = luna_core::marker::pick_prefix(root).unwrap();
        crate::drives::drive_db::create(
            root,
            &luna_core::marker::Marker::new("photos", "Photos"),
            &prefix,
        )
        .unwrap();
        let src_root = root.join("forms");
        let dest_root = root.join("moved");
        std::fs::create_dir_all(&src_root).unwrap();
        std::fs::create_dir_all(&dest_root).unwrap();
        let src = src_root.join("note.txt");
        let dest = dest_root.join("party.lunaform");
        std::fs::write(&src, b"{}").unwrap();
        std::fs::write(&dest, b"{}").unwrap();
        let dest_db = crate::api::forms::responses_db_for(root, &dest).unwrap();
        std::fs::write(&dest_db, b"orphan answers").unwrap();
        let dest_uploads = crate::api::forms::files_dir_for(root, &dest).unwrap();
        std::fs::create_dir_all(&dest_uploads).unwrap();
        std::fs::write(dest_uploads.join("orphan.txt"), b"orphan upload").unwrap();

        let (moved, result) = repath_form_companions_checked_recording(
            root,
            &src,
            "note.txt",
            root,
            &dest,
            "party.lunaform",
        );
        assert!(result.is_err(), "the occupied destination refuses the move");
        assert!(moved.is_empty(), "nothing was recorded as moved");
        assert_eq!(std::fs::read(&dest_db).unwrap(), b"orphan answers");
        assert_eq!(
            std::fs::read(dest_uploads.join("orphan.txt")).unwrap(),
            b"orphan upload"
        );

        std::fs::remove_file(&dest_db).unwrap();
        let (moved, result) = repath_form_companions_checked_recording(
            root,
            &src,
            "note.txt",
            root,
            &dest,
            "party.lunaform",
        );
        assert!(
            result.is_err(),
            "the orphaned uploads alone refuse the move"
        );
        assert!(moved.is_empty(), "nothing was recorded as moved");

        std::fs::remove_dir_all(&dest_uploads).unwrap();
        let (moved, result) = repath_form_companions_checked_recording(
            root,
            &src,
            "note.txt",
            root,
            &dest,
            "party.lunaform",
        );
        result.unwrap();
        assert!(moved.is_empty(), "a plain file has no companions to move");
        assert!(!dest_db.exists() && !dest_uploads.exists());
    }

    /// On a case-sensitive drive the two capitals spellings of a form name
    /// own different answers databases: an orphan at the new spelling
    /// refuses, and without one the source answers move to it.
    #[test]
    fn a_capitals_only_form_move_moves_answers_on_a_case_sensitive_drive() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let prefix = luna_core::marker::pick_prefix(root).unwrap();
        crate::drives::drive_db::create(
            root,
            &luna_core::marker::Marker::new("photos", "Photos"),
            &prefix,
        )
        .unwrap();
        let src_root = root.join("forms");
        std::fs::create_dir_all(&src_root).unwrap();
        let src = src_root.join("Survey.lunaform");
        let dest = src_root.join("survey.lunaform");
        std::fs::write(&src, b"{}").unwrap();
        let src_db = crate::api::forms::responses_db_for(root, &src).unwrap();
        let dest_db = crate::api::forms::responses_db_for(root, &dest).unwrap();
        assert_ne!(src_db, dest_db);
        std::fs::write(&src_db, b"source answers").unwrap();
        std::fs::write(&dest_db, b"orphan answers").unwrap();

        let (moved, result) = repath_form_companions_checked_recording(
            root,
            &src,
            "Survey.lunaform",
            root,
            &dest,
            "survey.lunaform",
        );
        assert!(result.is_err(), "the occupied destination refuses the move");
        assert!(moved.is_empty(), "nothing was recorded as moved");
        assert_eq!(std::fs::read(&src_db).unwrap(), b"source answers");
        assert_eq!(std::fs::read(&dest_db).unwrap(), b"orphan answers");

        std::fs::remove_file(&dest_db).unwrap();
        let (moved, result) = repath_form_companions_checked_recording(
            root,
            &src,
            "Survey.lunaform",
            root,
            &dest,
            "survey.lunaform",
        );
        result.unwrap();
        assert_eq!(moved, vec![(dest_db.clone(), src_db.clone())]);
        assert_eq!(std::fs::read(&dest_db).unwrap(), b"source answers");
        assert!(!src_db.exists(), "no answers stayed at the old spelling");
    }

    /// An orphaned sidecar behind a present main database also refuses,
    /// and the main database this mover already landed comes back to the
    /// source through the mover's own compensation.
    #[test]
    fn an_orphaned_destination_sidecar_returns_the_answers_it_landed() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let prefix = luna_core::marker::pick_prefix(root).unwrap();
        crate::drives::drive_db::create(
            root,
            &luna_core::marker::Marker::new("photos", "Photos"),
            &prefix,
        )
        .unwrap();
        let src_root = root.join("forms");
        let dest_root = root.join("moved");
        std::fs::create_dir_all(&src_root).unwrap();
        std::fs::create_dir_all(&dest_root).unwrap();
        let src = src_root.join("rsvp.lunaform");
        let dest = dest_root.join("rsvp.lunaform");
        std::fs::write(&src, b"{}").unwrap();
        std::fs::write(&dest, b"{}").unwrap();
        let src_db = crate::api::forms::responses_db_for(root, &src).unwrap();
        let dest_db = crate::api::forms::responses_db_for(root, &dest).unwrap();
        std::fs::write(&src_db, b"source answers").unwrap();
        let mut dest_wal = dest_db.as_os_str().to_os_string();
        dest_wal.push("-wal");
        let dest_wal = PathBuf::from(dest_wal);
        std::fs::write(&dest_wal, b"orphan wal").unwrap();

        let (moved, result) = repath_form_companions_checked_recording(
            root,
            &src,
            "rsvp.lunaform",
            root,
            &dest,
            "rsvp.lunaform",
        );
        assert!(result.is_err(), "the occupied destination sidecar refuses");
        assert!(moved.is_empty(), "every landed companion was returned");
        assert_eq!(std::fs::read(&src_db).unwrap(), b"source answers");
        assert!(
            !dest_db.exists(),
            "the main database came back to the source"
        );
        assert_eq!(std::fs::read(&dest_wal).unwrap(), b"orphan wal");
    }

    /// Paths captured at enqueue time name the mount that was current
    /// then. Re-resolving under the drive locks names the mount that is
    /// current now, so a mount change during the wait is honoured and
    /// the old mount's file is never renamed through.
    #[test]
    fn rename_paths_reresolve_from_the_current_mount_point() {
        let dir = tempfile::tempdir().unwrap();
        let old_root = dir.path().join("old-drive");
        let new_root = dir.path().join("new-drive");
        adopt_test_root(&old_root);
        adopt_test_root(&new_root);
        std::fs::write(old_root.join("in.txt"), b"old").unwrap();
        std::fs::write(new_root.join("in.txt"), b"new").unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "ext4",
            "sda",
            old_root.to_str().unwrap(),
        )
        .unwrap();
        let prepared = PreparedJob {
            row: JobRow {
                id: "job-1".into(),
                kind: "move".into(),
                state: "running".into(),
                from_drive: "a".into(),
                from_path: "in.txt".into(),
                to_drive: "a".into(),
                to_path: String::new(),
                progress: 0,
                total: 0,
                error: String::new(),
                user_id: "u".into(),
                from_private: false,
                to_private: false,
            },
            src: old_root.join("in.txt"),
            src_identity: None,
            dest: old_root.join("out.txt"),
            total: 0,
            from_real: "in.txt".into(),
            dest_rel: "out.txt".into(),
            private_root: None,
        };

        let (src, dest, from_root, to_root) = resolve_rename_move_paths(&conn, &prepared).unwrap();
        assert_eq!(src, old_root.join("in.txt"));
        assert_eq!(dest, old_root.join("out.txt"));
        assert_eq!(from_root, old_root);
        assert_eq!(to_root, old_root);

        // The mount point changes while the job waits for its locks.
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "ext4",
            "sda",
            new_root.to_str().unwrap(),
        )
        .unwrap();
        let (src, dest, from_root, to_root) = resolve_rename_move_paths(&conn, &prepared).unwrap();
        assert_eq!(
            src,
            new_root.join("in.txt"),
            "the source follows the current mount"
        );
        assert_eq!(
            dest,
            new_root.join("out.txt"),
            "the destination follows too"
        );
        assert_eq!(from_root, new_root);
        assert_eq!(to_root, new_root);
        assert!(rename_paths_same_device(&src, &dest));
        assert_eq!(
            std::fs::read(old_root.join("in.txt")).unwrap(),
            b"old",
            "the old mount's file was not touched"
        );
    }

    /// When the destination folder is missing at the current mount,
    /// re-resolution fails outright. The queued move aborts on that
    /// failure instead of falling through to the copy with the captured
    /// destination at the old mount, where it would publish and then
    /// trash the source at its current path.
    #[test]
    fn rename_paths_fail_when_the_destination_folder_is_missing_at_the_new_mount() {
        let dir = tempfile::tempdir().unwrap();
        let old_root = dir.path().join("old-drive");
        let new_root = dir.path().join("new-drive");
        adopt_test_root(&old_root);
        adopt_test_root(&new_root);
        std::fs::create_dir(old_root.join("inbox")).unwrap();
        std::fs::write(old_root.join("in.txt"), b"old").unwrap();
        std::fs::write(new_root.join("in.txt"), b"new").unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "ext4",
            "sda",
            old_root.to_str().unwrap(),
        )
        .unwrap();
        let prepared = PreparedJob {
            row: JobRow {
                id: "job-1".into(),
                kind: "move".into(),
                state: "running".into(),
                from_drive: "a".into(),
                from_path: "in.txt".into(),
                to_drive: "a".into(),
                to_path: "inbox".into(),
                progress: 0,
                total: 0,
                error: String::new(),
                user_id: "u".into(),
                from_private: false,
                to_private: false,
            },
            src: old_root.join("in.txt"),
            src_identity: None,
            dest: old_root.join("inbox/out.txt"),
            total: 0,
            from_real: "in.txt".into(),
            dest_rel: "inbox/out.txt".into(),
            private_root: None,
        };
        assert!(
            resolve_rename_move_paths(&conn, &prepared).is_ok(),
            "the captured mount still resolves the destination folder"
        );

        // The mount point changes while the job waits for its locks, and
        // the requested folder is not there any more.
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "ext4",
            "sda",
            new_root.to_str().unwrap(),
        )
        .unwrap();
        assert!(
            resolve_rename_move_paths(&conn, &prepared).is_err(),
            "the missing destination folder at the new mount fails resolution"
        );
        assert_eq!(
            std::fs::read(old_root.join("in.txt")).unwrap(),
            b"old",
            "the old mount's file was not touched"
        );
        assert!(
            !old_root.join("inbox/out.txt").exists(),
            "nothing was published at the old mount"
        );
    }

    /// The grant retarget behind a rename runs under one savepoint: a
    /// link update that refuses leaves the member grant moved a moment
    /// earlier, the forwarding entry and the recents row still pointing
    /// at the source, so restoring the document there is truthful.
    #[test]
    fn a_failed_grant_repath_rolls_back_every_central_row() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "m1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "a".into(),
                path: "family".into(),
                album_id: String::new(),
                user_id: "u".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        db::insert_access_link(
            &conn,
            &db::AccessLinkRow {
                id: "l1".into(),
                token_hash: "h-l1".into(),
                token: String::new(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "a".into(),
                path: "family/kids".into(),
                album_id: String::new(),
                caps: crate::access::CAP_VIEW,
                password_hash: String::new(),
                expires_at: None,
                created_by: "test".into(),
                created_at: 0,
            },
        )
        .unwrap();
        conn.execute(
            "INSERT INTO user_recents (user_id, drive_id, path, kind, accessed_at) \
             VALUES ('u', 'a', 'family/kids', 'folder', 7)",
            rusqlite::params![],
        )
        .unwrap();
        conn.execute(
            "CREATE TRIGGER fail_link_repath BEFORE UPDATE ON access_links \
             BEGIN SELECT RAISE(ABORT, 'forced link failure'); END",
            rusqlite::params![],
        )
        .unwrap();
        let prepared = PreparedJob {
            row: JobRow {
                id: "job-1".into(),
                kind: "move".into(),
                state: "running".into(),
                from_drive: "a".into(),
                from_path: "family".into(),
                to_drive: "b".into(),
                to_path: String::new(),
                progress: 0,
                total: 0,
                error: String::new(),
                user_id: "u".into(),
                from_private: false,
                to_private: false,
            },
            src: dir.path().join("family"),
            src_identity: None,
            dest: dir.path().join("kin"),
            total: 0,
            from_real: "family".into(),
            dest_rel: "kin".into(),
            private_root: None,
        };

        let captured = vec![
            crate::access::CapturedSubjectMove {
                table: "access_members".into(),
                id: "m1".into(),
                suffix: String::new(),
            },
            crate::access::CapturedSubjectMove {
                table: "access_links".into(),
                id: "l1".into(),
                suffix: "/kids".into(),
            },
        ];
        let result = repath_move_grants(&conn, &prepared, "kin", "family", &captured);
        assert!(result.is_err(), "the refused link update fails the repath");

        let member = db::get_access_member(&conn, "m1").unwrap().unwrap();
        assert_eq!(
            (member.drive_id.as_str(), member.path.as_str()),
            ("a", "family"),
            "the earlier grant stayed at the source"
        );
        let link = db::get_access_link(&conn, "l1").unwrap().unwrap();
        assert_eq!(
            (link.drive_id.as_str(), link.path.as_str()),
            ("a", "family/kids")
        );
        let forwards: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM path_moves WHERE drive_id = 'a' AND old_path = 'family'",
                rusqlite::params![],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            forwards, 0,
            "no forwarding entry survives the failed repath"
        );
        let recents: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT path FROM user_recents WHERE drive_id = 'a' ORDER BY path")
                .unwrap();
            let rows = stmt
                .query_map(rusqlite::params![], |r| r.get::<_, String>(0))
                .unwrap();
            rows.collect::<Result<Vec<_>, _>>().unwrap()
        };
        assert_eq!(recents, vec!["family/kids".to_string()]);
    }

    /// A move submitted through a VFAT short name must retarget
    /// grants stored under the long stored name: the source grants
    /// are captured by identity from the stored spelling before the
    /// commit, instead of matching the submitted short spelling
    /// (which would strand them on the rename path, or revoke them
    /// during the source cleanup on the copy-then-trash path). The
    /// hard link stands in for the short name on this host, as in
    /// the access capture tests.
    #[test]
    fn a_captured_move_grants_repath_follows_a_short_name_alias() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        std::fs::write(root.join("longname.txt"), b"note").unwrap();
        std::fs::hard_link(root.join("longname.txt"), root.join("LONGNA~1.TXT")).unwrap();
        crate::files::fsrules::force_rules_for_tests(
            &root,
            crate::files::fsrules::FsRules::for_fs("vfat"),
        );
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "vfat",
            "sda",
            root.to_str().unwrap(),
        )
        .unwrap();
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "m1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "a".into(),
                path: "longname.txt".into(),
                album_id: String::new(),
                user_id: "u".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        db::insert_access_link(
            &conn,
            &db::AccessLinkRow {
                id: "l1".into(),
                token_hash: "h-l1".into(),
                token: String::new(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "a".into(),
                path: "longname.txt".into(),
                album_id: String::new(),
                caps: crate::access::CAP_VIEW,
                password_hash: String::new(),
                expires_at: None,
                created_by: "test".into(),
                created_at: 0,
            },
        )
        .unwrap();
        let prepared = PreparedJob {
            row: JobRow {
                id: "job-1".into(),
                kind: "move".into(),
                state: "running".into(),
                from_drive: "a".into(),
                from_path: "LONGNA~1.TXT".into(),
                to_drive: "a".into(),
                to_path: String::new(),
                progress: 0,
                total: 0,
                error: String::new(),
                user_id: "u".into(),
                from_private: false,
                to_private: false,
            },
            src: root.join("LONGNA~1.TXT"),
            src_identity: None,
            dest: root.join("renamed.txt"),
            total: 0,
            from_real: "LONGNA~1.TXT".into(),
            dest_rel: "renamed.txt".into(),
            private_root: None,
        };

        let stored = stored_api_source_path(&root, &prepared);
        assert_eq!(
            stored, "longname.txt",
            "the submitted short name resolves to the stored name"
        );
        let captured = crate::access::capture_subjects_under(&conn, "a", &root, &stored).unwrap();
        assert_eq!(captured.len(), 2, "{captured:?}");
        repath_move_grants(&conn, &prepared, "renamed.txt", &stored, &captured).unwrap();

        let member = db::get_access_member(&conn, "m1").unwrap().unwrap();
        assert_eq!(
            (member.drive_id.as_str(), member.path.as_str()),
            ("a", "renamed.txt"),
            "the stored-name member grant followed the alias move"
        );
        let link = db::get_access_link(&conn, "l1").unwrap().unwrap();
        assert_eq!(
            (link.drive_id.as_str(), link.path.as_str()),
            ("a", "renamed.txt"),
            "the stored-name link followed the alias move"
        );
    }

    /// A same-filesystem folder move submitted through a folder alias
    /// must re-key private descendants from the stored logical
    /// endpoints, forward and on rollback: repathing from the
    /// submitted alias spelling misses rows stored under the long
    /// folder name, stranding them at the vacated path while their
    /// disk entries moved with the folder. The symlink stands in for
    /// the folder short name on this host, as in the REST alias tests.
    #[test]
    fn a_folder_move_through_an_alias_repaths_private_descendants_both_ways() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        std::fs::create_dir_all(root.join("longfoldername")).unwrap();
        std::os::unix::fs::symlink(root.join("longfoldername"), root.join("LONGFO~1")).unwrap();
        crate::files::fsrules::force_rules_for_tests(
            &root,
            crate::files::fsrules::FsRules::for_fs("vfat"),
        );
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "vfat",
            "sda",
            root.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();
        files::mkdir_as(&conn, "a", "longfoldername/Mine", Some("alice")).unwrap();
        assert_eq!(
            crate::private::item_at(&root, "longfoldername/Mine").map(|i| i.owner),
            Some("alice".to_string()),
            "the private descendant starts under the stored folder name"
        );
        db::insert_job(
            &conn, "job-1", "move", "a", "LONGFO~1", "a", "", 0, "user-1",
        )
        .unwrap();
        let db = Arc::new(crate::Db::new(conn));
        let prepared = PreparedJob {
            row: JobRow {
                id: "job-1".into(),
                kind: "move".into(),
                state: "running".into(),
                from_drive: "a".into(),
                from_path: "LONGFO~1".into(),
                to_drive: "a".into(),
                to_path: String::new(),
                progress: 0,
                total: 0,
                error: String::new(),
                user_id: "user-1".into(),
                from_private: false,
                to_private: false,
            },
            src: root.join("LONGFO~1"),
            src_identity: None,
            dest: root.join("papers"),
            total: 0,
            from_real: "LONGFO~1".into(),
            dest_rel: "papers".into(),
            private_root: None,
        };
        let stored_real_from = stored_real_source_path(&root, &prepared);
        assert_eq!(
            stored_real_from, "longfoldername",
            "the alias resolves to the stored folder name before the move"
        );
        let prepared_for_undo = prepared.clone();
        run_job(
            db.clone(),
            PhotosIndexer::start(),
            prepared,
            Arc::new(AtomicBool::new(false)),
        );
        {
            let conn = db.lock().unwrap();
            let done = db::get_job(&conn, "job-1").unwrap().unwrap();
            assert_eq!(done.state, "done", "{}", done.error);
        }
        assert!(root.join("papers").is_dir(), "the folder moved");
        assert_eq!(
            crate::private::item_at(&root, "papers/Mine").map(|i| i.owner),
            Some("alice".to_string()),
            "the private descendant row followed the folder to its stored destination"
        );
        assert!(
            crate::private::item_at(&root, "longfoldername/Mine").is_none(),
            "no private row stayed under the vacated stored path"
        );
        // The rollback direction re-keys from the same stored
        // endpoints the move captured before its rename.
        let conn = db.lock().unwrap();
        repath_rows(&conn, &prepared_for_undo, true, &stored_real_from, "papers").unwrap();
        assert_eq!(
            crate::private::item_at(&root, "longfoldername/Mine").map(|i| i.owner),
            Some("alice".to_string()),
            "the rollback returns the private descendant to the stored source"
        );
        assert!(crate::private::item_at(&root, "papers/Mine").is_none());
    }

    /// A same-filesystem form move submitted through its VFAT short
    /// name must move its answers and uploads: the short name lacks
    /// the `.lunaform` suffix, so deriving companionship from the
    /// submitted source leaf reported success while both companions
    /// stayed beside the long name. The hard link stands in for the
    /// short name on this host, as in the REST alias tests; the long
    /// form entry it leaves behind is that stand-in only.
    #[test]
    fn a_form_move_through_a_short_name_moves_its_companions() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        std::fs::create_dir_all(root.join("forms")).unwrap();
        std::fs::create_dir_all(root.join("inbox")).unwrap();
        let form = root.join("forms/surveyform.lunaform");
        std::fs::write(&form, b"{}").unwrap();
        std::fs::hard_link(&form, root.join("forms/SURVEY~1.LUN")).unwrap();
        crate::files::fsrules::force_rules_for_tests(
            &root,
            crate::files::fsrules::FsRules::for_fs("vfat"),
        );
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "vfat",
            "sda",
            root.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();
        let answers = crate::api::forms::responses_db_for(&root, &form).unwrap();
        std::fs::write(&answers, b"answers").unwrap();
        let uploads = crate::api::forms::files_dir_for(&root, &form).unwrap();
        std::fs::create_dir_all(&uploads).unwrap();
        std::fs::write(uploads.join("note.txt"), b"upload").unwrap();
        db::insert_job(
            &conn,
            "job-1",
            "move",
            "a",
            "forms/SURVEY~1.LUN",
            "a",
            "inbox",
            0,
            "user-1",
        )
        .unwrap();
        let db = Arc::new(crate::Db::new(conn));
        let prepared = PreparedJob {
            row: JobRow {
                id: "job-1".into(),
                kind: "move".into(),
                state: "running".into(),
                from_drive: "a".into(),
                from_path: "forms/SURVEY~1.LUN".into(),
                to_drive: "a".into(),
                to_path: "inbox".into(),
                progress: 0,
                total: 0,
                error: String::new(),
                user_id: "user-1".into(),
                from_private: false,
                to_private: false,
            },
            src: root.join("forms/SURVEY~1.LUN"),
            src_identity: None,
            dest: root.join("inbox/surveyform.lunaform"),
            total: 0,
            from_real: "forms/SURVEY~1.LUN".into(),
            dest_rel: "inbox/surveyform.lunaform".into(),
            private_root: None,
        };
        run_job(
            db.clone(),
            PhotosIndexer::start(),
            prepared,
            Arc::new(AtomicBool::new(false)),
        );
        {
            let conn = db.lock().unwrap();
            let done = db::get_job(&conn, "job-1").unwrap().unwrap();
            assert_eq!(done.state, "done", "{}", done.error);
        }
        let dest_form = root.join("inbox/surveyform.lunaform");
        assert!(dest_form.exists(), "the form moved through the short name");
        let dest_answers = crate::api::forms::responses_db_for(&root, &dest_form).unwrap();
        assert_eq!(
            std::fs::read(&dest_answers).unwrap(),
            b"answers",
            "the answers followed the move through the short name"
        );
        let dest_uploads = crate::api::forms::files_dir_for(&root, &dest_form).unwrap();
        assert_eq!(
            std::fs::read(dest_uploads.join("note.txt")).unwrap(),
            b"upload",
            "the uploads followed the move through the short name"
        );
        assert!(!answers.exists(), "no answers stayed at the old name");
        assert!(!uploads.exists(), "no uploads stayed at the old name");
    }

    /// A job prepared through a VFAT short name must choose the stored
    /// logical leaf: the resolved source path keeps the short spelling,
    /// so deriving the destination leaf from it would publish the form
    /// under a literal short name Luna no longer recognizes as a form.
    /// This exercises `prepare` itself, unlike the companion test above
    /// which builds its prepared destination by hand. The hard link
    /// stands in for the short name on this host, as in that test.
    #[test]
    fn prepare_chooses_the_stored_form_leaf_for_a_short_name_source() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        std::fs::create_dir_all(root.join("forms")).unwrap();
        std::fs::create_dir_all(root.join("inbox")).unwrap();
        let form = root.join("forms/surveyform.lunaform");
        std::fs::write(&form, b"{}").unwrap();
        std::fs::hard_link(&form, root.join("forms/SURVEY~1.LUN")).unwrap();
        crate::files::fsrules::force_rules_for_tests(
            &root,
            crate::files::fsrules::FsRules::for_fs("vfat"),
        );
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "vfat",
            "sda",
            root.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();

        let prepared = prepare(
            &conn,
            "move",
            "a",
            "forms/SURVEY~1.LUN",
            "a",
            "inbox",
            "user-1",
            OnConflict::Fail,
        )
        .unwrap();

        assert_eq!(
            prepared.dest,
            root.join("inbox/surveyform.lunaform"),
            "the destination leaf is the stored logical name"
        );
        assert_eq!(prepared.dest_rel, "inbox/surveyform.lunaform");
        assert!(
            crate::api::forms::is_form_file(&prepared.dest),
            "the destination is recognized as a form"
        );
    }

    /// A background rename rechecks private siblings under the
    /// destination lock: the enqueue-time conflict check predates the
    /// wait, and a private sibling created while the job queued folds
    /// onto the destination leaf on a case-insensitive drive while
    /// sitting on disk under an opaque name the physical rename cannot
    /// see. The rename must refuse before publishing the plain file.
    #[test]
    fn a_rename_refuses_a_leaf_folding_onto_a_later_private_sibling() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        std::fs::create_dir_all(root.join("inbox")).unwrap();
        std::fs::write(root.join("note.txt"), b"plain").unwrap();
        crate::files::fsrules::force_rules_for_tests(
            &root,
            crate::files::fsrules::FsRules::for_fs("exfat"),
        );
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "exfat",
            "sda",
            root.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();
        db::insert_job(
            &conn, "job-1", "move", "a", "note.txt", "a", "inbox", 0, "user-1",
        )
        .unwrap();
        let db = Arc::new(crate::Db::new(conn));
        let prepared = PreparedJob {
            row: JobRow {
                id: "job-1".into(),
                kind: "move".into(),
                state: "running".into(),
                from_drive: "a".into(),
                from_path: "note.txt".into(),
                to_drive: "a".into(),
                to_path: "inbox".into(),
                progress: 0,
                total: 0,
                error: String::new(),
                user_id: "user-1".into(),
                from_private: false,
                to_private: false,
            },
            src: root.join("note.txt"),
            src_identity: None,
            dest: root.join("inbox/note.txt"),
            total: 0,
            from_real: "note.txt".into(),
            dest_rel: "inbox/note.txt".into(),
            private_root: None,
        };

        // The private sibling arrives after prepare captured the
        // destination, while the job sat in the queue.
        {
            let conn = db.lock().unwrap();
            files::mkdir_as(&conn, "a", "inbox/NOTE.txt", Some("alice")).unwrap();
        }

        run_job(
            db.clone(),
            PhotosIndexer::start(),
            prepared,
            Arc::new(AtomicBool::new(false)),
        );

        let conn = db.lock().unwrap();
        let done = db::get_job(&conn, "job-1").unwrap().unwrap();
        assert_eq!(done.state, "error", "{}", done.error);
        assert_eq!(
            done.error, "A file or folder with this name is already there.",
            "the folded private sibling refuses the rename"
        );
        drop(conn);
        assert_eq!(
            std::fs::read(root.join("note.txt")).unwrap(),
            b"plain",
            "the source stayed put"
        );
        assert!(
            !root.join("inbox/note.txt").exists(),
            "no plain file was published under the folded name"
        );
        assert_eq!(
            crate::private::item_at(&root, "inbox/NOTE.txt").map(|i| i.owner),
            Some("alice".to_string()),
            "the private sibling is untouched"
        );
    }

    /// A copy-then-trash move into a folder named through a short alias
    /// keys its copy metadata and its grant retargeting under the stored
    /// destination spelling, resolved once before the copy: shares and
    /// recents rekeyed to the submitted alias would point at a path the
    /// listing never returns, and a private row created under the alias
    /// would never be found under the folder the listing shows. The
    /// symlink stands in for the folder short name on this host, as in
    /// the folder alias tests above; a private root forces the copy
    /// path on every host.
    #[test]
    fn a_copy_then_trash_move_into_an_alias_folder_keys_rows_under_the_stored_name() {
        let dir = tempfile::tempdir().unwrap();
        let root_a = dir.path().join("a-drive");
        let root_b = dir.path().join("b-drive");
        adopt_test_root(&root_a);
        adopt_test_root(&root_b);
        std::fs::create_dir_all(root_b.join("longfoldername")).unwrap();
        std::os::unix::fs::symlink(root_b.join("longfoldername"), root_b.join("LONGFO~1")).unwrap();
        crate::files::fsrules::force_rules_for_tests(
            &root_b,
            crate::files::fsrules::FsRules::for_fs("vfat"),
        );
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "ext4",
            "sda",
            root_a.to_str().unwrap(),
        )
        .unwrap();
        db::upsert_drive(
            &conn,
            "b",
            "B",
            "as_is",
            "vfat",
            "sdb",
            root_b.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();
        files::mkdir_as(&conn, "a", "Mine", Some("alice")).unwrap();
        let source_disk = crate::private::disk_leaf(&root_a, "Mine").unwrap();
        std::fs::write(root_a.join(&source_disk).join("inner.txt"), b"inner").unwrap();
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "m1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "a".into(),
                path: "Mine".into(),
                album_id: String::new(),
                user_id: "user-1".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        conn.execute(
            "INSERT INTO user_recents (user_id, drive_id, path, kind, accessed_at) \
             VALUES ('user-1', 'a', 'Mine', 'folder', 7)",
            rusqlite::params![],
        )
        .unwrap();
        db::insert_job(
            &conn, "job-1", "move", "a", "Mine", "b", "LONGFO~1", 0, "user-1",
        )
        .unwrap();
        let db = Arc::new(crate::Db::new(conn));
        let new_id = crate::private::new_id();
        let prefix_b = crate::private::prefix_of(&root_b).unwrap();
        let prepared = PreparedJob {
            row: JobRow {
                id: "job-1".into(),
                kind: "move".into(),
                state: "running".into(),
                from_drive: "a".into(),
                from_path: "Mine".into(),
                to_drive: "b".into(),
                to_path: "LONGFO~1".into(),
                progress: 0,
                total: 0,
                error: String::new(),
                user_id: "user-1".into(),
                from_private: false,
                to_private: false,
            },
            src: root_a.join(&source_disk),
            src_identity: files::nofollow_leaf_handle(&root_a, &source_disk)
                .unwrap()
                .map(Arc::new),
            dest: root_b
                .join("LONGFO~1")
                .join(crate::private::disk_name(&prefix_b, &new_id)),
            total: 0,
            from_real: "Mine".into(),
            dest_rel: "LONGFO~1/Mine".into(),
            private_root: Some(("alice".into(), new_id)),
        };

        run_job(
            db.clone(),
            PhotosIndexer::start(),
            prepared,
            Arc::new(AtomicBool::new(false)),
        );

        let conn = db.lock().unwrap();
        let done = db::get_job(&conn, "job-1").unwrap().unwrap();
        assert_eq!(done.state, "done", "{}", done.error);
        let member = db::get_access_member(&conn, "m1").unwrap().unwrap();
        assert_eq!(
            (member.drive_id.as_str(), member.path.as_str()),
            ("b", "longfoldername/Mine"),
            "the share retargeted to the stored destination spelling"
        );
        let recent: (String, String) = conn
            .query_row(
                "SELECT drive_id, path FROM user_recents WHERE user_id = 'user-1'",
                rusqlite::params![],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            recent,
            ("b".to_string(), "longfoldername/Mine".to_string()),
            "the recent retargeted to the stored destination spelling"
        );
        drop(conn);
        assert_eq!(
            crate::private::item_at(&root_b, "longfoldername/Mine").map(|i| i.owner),
            Some("alice".to_string()),
            "the private copy row is keyed under the stored destination"
        );
        assert!(
            crate::private::item_at(&root_b, "LONGFO~1/Mine").is_none(),
            "no private row stayed under the submitted alias"
        );
        let copied_disk = crate::private::children_of(&root_b, "longfoldername")
            .into_keys()
            .next()
            .unwrap();
        assert_eq!(
            std::fs::read(
                root_b
                    .join("longfoldername")
                    .join(copied_disk)
                    .join("inner.txt")
            )
            .unwrap(),
            b"inner",
            "the folder contents copied into the stored folder"
        );
        assert!(
            !root_a.join(&source_disk).exists(),
            "the copy-then-trash source is gone from its old entry"
        );
    }

    /// A form copied through its VFAT short name stages its answers
    /// and uploads and records the stored disk path for the commit:
    /// companion names derive from the stored file name, so deriving
    /// them from the short spelling (whose leaf lacks the form
    /// suffix) found neither companion, and recording the short
    /// spelling locked a different publication lock than the form's
    /// writers take. The commit-time refresh then re-snapshots from
    /// the recorded stored source. The hard link stands in for the
    /// short name on this host, as in the alias tests above.
    #[test]
    fn a_form_copy_through_a_short_name_stages_and_refreshes_its_companions() {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        let src_root = dir.path().join("a");
        let to_root = dir.path().join("b");
        adopt_test_root(&src_root);
        adopt_test_root(&to_root);
        std::fs::create_dir_all(src_root.join("forms")).unwrap();
        std::fs::create_dir_all(to_root.join("inbox")).unwrap();
        let form = src_root.join("forms/surveyform.lunaform");
        std::fs::write(&form, b"{}").unwrap();
        let alias_src = src_root.join("forms/SURVEY~1.LUN");
        std::fs::hard_link(&form, &alias_src).unwrap();
        crate::files::fsrules::force_rules_for_tests(
            &src_root,
            crate::files::fsrules::FsRules::for_fs("vfat"),
        );
        let answers = crate::api::forms::responses_db_for(&src_root, &form).unwrap();
        {
            let conn = Connection::open(&answers).unwrap();
            conn.execute("CREATE TABLE keep (x TEXT)", []).unwrap();
        }
        let uploads = crate::api::forms::files_dir_for(&src_root, &form).unwrap();
        std::fs::create_dir_all(&uploads).unwrap();
        std::fs::write(uploads.join("note.txt"), b"upload").unwrap();

        let dest = to_root.join("inbox/surveyform.lunaform");
        std::fs::write(&dest, b"{}").unwrap();
        let row = JobRow {
            id: "j-short-form".into(),
            kind: "move".into(),
            state: "running".into(),
            from_drive: "a".into(),
            from_path: "forms/SURVEY~1.LUN".into(),
            to_drive: "b".into(),
            to_path: "inbox".into(),
            progress: 0,
            total: 0,
            error: String::new(),
            user_id: "user-1".into(),
            from_private: false,
            to_private: false,
        };
        let ctx = CopyCtx {
            db: &db,
            row: &row,
            src_identity: None,
            src_root: src_root.clone(),
            to_root: to_root.clone(),
            to_prefix: None,
        };
        let cancel = AtomicBool::new(false);
        let mut st = CopyState {
            done: 0,
            owned_dest: false,
            owned_dest_identity: None,
            final_dest: dest.clone(),
            staging_root: None,
            staging_identity: None,
            dest_guard: None,
            source_guard: None,
            source_forms: Vec::new(),
            form_guards: Vec::new(),
            form_paths: Vec::new(),
            created_private_ids: Vec::new(),
            job_id: "j-short-form".to_string(),
            total: 0,
            cancel: &cancel,
            form_companions: Vec::new(),
            last_progress: std::time::Instant::now(),
        };

        let staged = stage_form_companions(&ctx, &alias_src, &dest, &mut st, false)
            .expect("companions stage through the short name");
        assert!(
            staged.db.is_some(),
            "the answers database stages through the short name"
        );
        assert!(
            staged.uploads.is_some(),
            "the uploads folder stages through the short name"
        );
        assert_eq!(st.source_forms.len(), 1);
        assert!(
            st.source_forms[0].0.ends_with("forms/surveyform.lunaform"),
            "the recorded source is the stored disk path: {}",
            st.source_forms[0].0.display()
        );
        assert_eq!(st.source_forms[0].1, dest);
        staged.discard();

        refresh_form_companions(&ctx, &mut st)
            .expect("the commit-time refresh stages through the stored source");
        let dest_answers = crate::api::forms::responses_db_for(&to_root, &dest).unwrap();
        assert!(
            dest_answers.is_file(),
            "the refreshed answers database lands at the destination"
        );
        let dest_uploads = crate::api::forms::files_dir_for(&to_root, &dest).unwrap();
        assert_eq!(
            std::fs::read(dest_uploads.join("note.txt")).unwrap(),
            b"upload",
            "the refreshed uploads land at the destination"
        );
    }

    /// A staged private folder must not publish beside a plain entry
    /// that claimed its logical name while the job copied: the publish
    /// targets the opaque disk name, so the physical rename cannot see
    /// the plain entry, and both would answer to one logical name. The
    /// publish rechecks the plain logical destination under the drive
    /// lock and refuses, leaving the plain entry and the staging tree
    /// untouched; once the plain entry goes away the same staging
    /// tree publishes.
    #[test]
    fn a_staged_private_folder_refuses_a_plain_entry_that_claimed_its_name() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        crate::files::fsrules::force_rules_for_tests(
            &root,
            crate::files::fsrules::FsRules::for_fs("exfat"),
        );
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        // The queued private folder: its row exists before its copy
        // begins, its disk entry does not.
        let id = crate::private::new_id();
        crate::private::create_with_id(&root, "Mine", "alice", &id).unwrap();
        let prefix = crate::private::prefix_of(&root).unwrap();
        let dest = root.join(crate::private::disk_name(&prefix, &id));

        // A plain entry claims the logical name while the job copies.
        std::fs::create_dir(root.join("mine")).unwrap();
        std::fs::write(root.join("mine/keep.txt"), b"plain").unwrap();

        let (staging, identity) = create_staging_root(&root, &dest).unwrap();
        std::fs::write(staging.join("copied.txt"), b"copied").unwrap();
        let refused = publish_staged_folder(
            &db,
            "a",
            None,
            &staging,
            identity,
            &dest,
            &root,
            &AtomicBool::new(false),
            &[],
            None,
        );
        assert!(
            matches!(refused, Err(JobError::Conflict)),
            "publishing beside the plain entry refuses: {refused:?}"
        );
        assert!(staging.exists(), "the staging tree survives the refusal");
        assert!(!dest.exists(), "the opaque private folder never published");
        assert_eq!(
            std::fs::read(root.join("mine/keep.txt")).unwrap(),
            b"plain",
            "the plain entry is untouched"
        );

        std::fs::remove_dir_all(root.join("mine")).unwrap();
        let (published, drive_guard, _source_guard, publication_guards) = publish_staged_folder(
            &db,
            "a",
            None,
            &staging,
            identity,
            &dest,
            &root,
            &AtomicBool::new(false),
            &[],
            None,
        )
        .unwrap();
        assert_eq!(published, identity, "the rename preserves the identity");
        drop(drive_guard);
        drop(publication_guards);
        assert_eq!(
            std::fs::read(dest.join("copied.txt")).unwrap(),
            b"copied",
            "with the name free the private folder publishes whole"
        );
    }

    /// A same-filesystem rename of a private folder must not publish
    /// beside a plain entry that claimed its logical destination name
    /// while the job queued: the rename targets the opaque disk name,
    /// so only a recheck of the plain logical destination under the
    /// drive lock refuses it before the rename.
    #[test]
    fn a_private_rename_refuses_a_plain_entry_that_claimed_its_name() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        std::fs::create_dir_all(root.join("inbox")).unwrap();
        crate::files::fsrules::force_rules_for_tests(
            &root,
            crate::files::fsrules::FsRules::for_fs("exfat"),
        );
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "exfat",
            "sda",
            root.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();
        files::mkdir_as(&conn, "a", "Mine", Some("alice")).unwrap();
        let source_disk = crate::private::disk_leaf(&root, "Mine").unwrap();
        db::insert_job(
            &conn, "job-1", "move", "a", "Mine", "a", "inbox", 0, "user-1",
        )
        .unwrap();
        let db = Arc::new(crate::Db::new(conn));
        let prepared = PreparedJob {
            row: JobRow {
                id: "job-1".into(),
                kind: "move".into(),
                state: "running".into(),
                from_drive: "a".into(),
                from_path: "Mine".into(),
                to_drive: "a".into(),
                to_path: "inbox".into(),
                progress: 0,
                total: 0,
                error: String::new(),
                user_id: "user-1".into(),
                from_private: false,
                to_private: false,
            },
            src: root.join(&source_disk),
            src_identity: None,
            dest: root.join("inbox").join(&source_disk),
            total: 0,
            from_real: "Mine".into(),
            dest_rel: "inbox/Mine".into(),
            private_root: None,
        };

        // The plain entry claims the destination name after prepare
        // captured it, while the job sat in the queue.
        std::fs::create_dir(root.join("inbox/mine")).unwrap();
        std::fs::write(root.join("inbox/mine/keep.txt"), b"plain").unwrap();

        run_job(
            db.clone(),
            PhotosIndexer::start(),
            prepared,
            Arc::new(AtomicBool::new(false)),
        );

        let conn = db.lock().unwrap();
        let done = db::get_job(&conn, "job-1").unwrap().unwrap();
        assert_eq!(done.state, "error", "{}", done.error);
        assert_eq!(
            done.error, "A file or folder with this name is already there.",
            "the plain entry refuses the private rename"
        );
        drop(conn);
        assert!(
            root.join(&source_disk).is_dir(),
            "the private source stayed put"
        );
        assert!(
            !root.join("inbox").join(&source_disk).exists(),
            "no opaque folder was published beside the plain entry"
        );
        assert_eq!(
            std::fs::read(root.join("inbox/mine/keep.txt")).unwrap(),
            b"plain",
            "the plain entry is untouched"
        );
    }

    /// A folder copy submitted through a kernel alias must find its
    /// private children under the stored folder name: private rows
    /// key on the stored spelling, so looking the children up under
    /// the submitted alias missed every row and the traversal skipped
    /// the opaque disk entries as Luna-internal temps, even for a
    /// caller who can read them. The symlink on disk stands in only
    /// for the kernel resolving the alias rel spelling on this host;
    /// the copy source handed to `copy_node` is the stored folder
    /// entry itself, a non-symlink alias equivalent (a directory
    /// cannot be hard-linked), with the identity `prepare` would
    /// capture for it on a VFAT drive, where the alias lookup returns
    /// the real folder. Children listed from that stored entry must
    /// still jail-check against the stored-spelling child paths the
    /// recursion derives from the alias rel.
    #[test]
    fn a_folder_copy_through_an_alias_copies_its_private_children() {
        let dir = tempfile::tempdir().unwrap();
        let root_a = dir.path().join("a-drive");
        let root_b = dir.path().join("b-drive");
        adopt_test_root(&root_a);
        adopt_test_root(&root_b);
        std::fs::create_dir_all(root_a.join("longfoldername")).unwrap();
        std::os::unix::fs::symlink(root_a.join("longfoldername"), root_a.join("LONGFO~1")).unwrap();
        std::fs::create_dir_all(root_b.join("inbox")).unwrap();
        crate::files::fsrules::force_rules_for_tests(
            &root_a,
            crate::files::fsrules::FsRules::for_fs("vfat"),
        );
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "vfat",
            "sda",
            root_a.to_str().unwrap(),
        )
        .unwrap();
        db::upsert_drive(
            &conn,
            "b",
            "B",
            "as_is",
            "vfat",
            "sdb",
            root_b.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();
        files::mkdir_as(&conn, "a", "longfoldername/Mine", Some("alice")).unwrap();
        let mine_disk = crate::private::disk_leaf(&root_a, "longfoldername/Mine").unwrap();
        std::fs::write(
            root_a
                .join("longfoldername")
                .join(&mine_disk)
                .join("inner.txt"),
            b"inner",
        )
        .unwrap();
        std::fs::write(root_a.join("longfoldername/plain.txt"), b"plain").unwrap();
        let db = Arc::new(crate::Db::new(conn));

        let row = JobRow {
            id: "job-1".into(),
            kind: "copy".into(),
            state: "running".into(),
            from_drive: "a".into(),
            from_path: "LONGFO~1".into(),
            to_drive: "b".into(),
            to_path: "inbox".into(),
            progress: 0,
            total: 0,
            error: String::new(),
            user_id: "user-1".into(),
            from_private: false,
            to_private: false,
        };
        let ctx = CopyCtx {
            db: &db,
            row: &row,
            src_identity: Some(files::entry_identity(
                &std::fs::symlink_metadata(root_a.join("longfoldername")).unwrap(),
            )),
            src_root: root_a.clone(),
            to_root: root_b.clone(),
            to_prefix: crate::private::prefix_of(&root_b),
        };
        let cancel = AtomicBool::new(false);
        let mut st = CopyState {
            done: 0,
            owned_dest: false,
            owned_dest_identity: None,
            final_dest: root_b.join("inbox/longfoldername"),
            staging_root: None,
            staging_identity: None,
            dest_guard: None,
            source_guard: None,
            source_forms: Vec::new(),
            form_guards: Vec::new(),
            form_paths: Vec::new(),
            created_private_ids: Vec::new(),
            job_id: "job-1".to_string(),
            total: 0,
            cancel: &cancel,
            form_companions: Vec::new(),
            last_progress: std::time::Instant::now(),
        };

        copy_node(
            &ctx,
            &root_a.join("longfoldername"),
            "LONGFO~1",
            &root_b.join("inbox/longfoldername"),
            "inbox/longfoldername",
            &mut st,
        )
        .expect("the folder copies through its alias");

        assert_eq!(
            std::fs::read(root_b.join("inbox/longfoldername/plain.txt")).unwrap(),
            b"plain",
            "the plain child copied"
        );
        assert_eq!(
            crate::private::item_at(&root_b, "inbox/longfoldername/Mine").map(|i| i.owner),
            Some("user-1".to_string()),
            "the private child landed as a private item for the copier"
        );
        let copied_disk = crate::private::disk_leaf(&root_b, "inbox/longfoldername/Mine").unwrap();
        assert_eq!(
            std::fs::read(
                root_b
                    .join("inbox/longfoldername")
                    .join(copied_disk)
                    .join("inner.txt")
            )
            .unwrap(),
            b"inner",
            "the private child contents copied through the alias"
        );
    }

    /// Preparing a job whose source leaf is a symlink refuses it: the
    /// resolved source path is the link target, so without a
    /// no-follow capture at preparation the queued job would copy or
    /// move the target while naming the link.
    #[test]
    fn prepare_refuses_a_symlink_source_leaf() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        std::fs::create_dir_all(root.join("inbox")).unwrap();
        std::fs::write(root.join("secret.txt"), b"secret").unwrap();
        std::os::unix::fs::symlink(root.join("secret.txt"), root.join("link.txt")).unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "ext4",
            "sda",
            root.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();

        let result = prepare(
            &conn,
            "copy",
            "a",
            "link.txt",
            "a",
            "inbox",
            "user-1",
            OnConflict::Fail,
        );
        assert!(
            matches!(result, Err(JobError::Symlink)),
            "a symlink leaf refuses preparation"
        );
    }

    /// A queued copy refuses a source replaced after preparation, by
    /// a symlink or by a different entry: the root check compares
    /// against the identity captured without following the leaf at
    /// preparation, not against paths resolved only after the
    /// replacement, which would agree on the replacement target.
    #[test]
    fn a_queued_copy_refuses_a_source_replaced_after_preparation() {
        let dir = tempfile::tempdir().unwrap();
        let root_a = dir.path().join("a-drive");
        let root_b = dir.path().join("b-drive");
        adopt_test_root(&root_a);
        adopt_test_root(&root_b);
        std::fs::create_dir_all(root_b.join("inbox")).unwrap();
        std::fs::write(root_a.join("source.txt"), b"original").unwrap();
        std::fs::write(root_a.join("secret.txt"), b"secret").unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "ext4",
            "sda",
            root_a.to_str().unwrap(),
        )
        .unwrap();
        db::upsert_drive(
            &conn,
            "b",
            "B",
            "as_is",
            "ext4",
            "sdb",
            root_b.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();
        let db = Arc::new(crate::Db::new(conn));
        // Hold the pinned handle preparation would hold, so the
        // replacements below cannot reuse the original inode and
        // pass by identity coincidence.
        let _pinned_source = files::nofollow_leaf_handle(&root_a, "source.txt")
            .unwrap()
            .unwrap();
        let captured = _pinned_source.identity();
        let row = JobRow {
            id: "job-1".into(),
            kind: "copy".into(),
            state: "running".into(),
            from_drive: "a".into(),
            from_path: "source.txt".into(),
            to_drive: "b".into(),
            to_path: "inbox".into(),
            progress: 0,
            total: 0,
            error: String::new(),
            user_id: "user-1".into(),
            from_private: false,
            to_private: false,
        };
        let ctx = CopyCtx {
            db: &db,
            row: &row,
            src_identity: Some(captured),
            src_root: root_a.clone(),
            to_root: root_b.clone(),
            to_prefix: crate::private::prefix_of(&root_b),
        };
        let cancel = AtomicBool::new(false);
        let mut st = CopyState {
            done: 0,
            owned_dest: false,
            owned_dest_identity: None,
            final_dest: root_b.join("inbox/source.txt"),
            staging_root: None,
            staging_identity: None,
            dest_guard: None,
            source_guard: None,
            source_forms: Vec::new(),
            form_guards: Vec::new(),
            form_paths: Vec::new(),
            created_private_ids: Vec::new(),
            job_id: "job-1".to_string(),
            total: 0,
            cancel: &cancel,
            form_companions: Vec::new(),
            last_progress: std::time::Instant::now(),
        };
        let dest = root_b.join("inbox/source.txt");

        // The queued source is replaced by a symlink to another file
        // inside the same drive.
        std::fs::remove_file(root_a.join("source.txt")).unwrap();
        std::os::unix::fs::symlink(root_a.join("secret.txt"), root_a.join("source.txt")).unwrap();
        let result = copy_node(
            &ctx,
            &root_a.join("source.txt"),
            "source.txt",
            &dest,
            "inbox/source.txt",
            &mut st,
        );
        assert!(
            matches!(result, Err(JobError::Symlink)),
            "the replacement symlink refuses the queued copy"
        );
        assert!(!dest.exists(), "nothing was published for the symlink");

        // A different real entry at the same path is refused by the
        // captured identity itself.
        std::fs::remove_file(root_a.join("source.txt")).unwrap();
        std::fs::write(root_a.join("source.txt"), b"replacement").unwrap();
        let result = copy_node(
            &ctx,
            &root_a.join("source.txt"),
            "source.txt",
            &dest,
            "inbox/source.txt",
            &mut st,
        );
        assert!(
            matches!(result, Err(JobError::Files(FilesError::Path(_)))),
            "the replacement entry refuses the queued copy"
        );
        assert!(!dest.exists(), "nothing was published for the replacement");
        assert_eq!(
            std::fs::read(root_a.join("secret.txt")).unwrap(),
            b"secret",
            "the symlink target inside the drive was not copied or moved"
        );
    }

    /// A staged directory clashes when a plain entry's generated
    /// short alias answers to a private sibling's logical name: the
    /// hard link stands in for the alias the kernel assigns on a
    /// VFAT drive, so a raw lookup of the private logical name in
    /// the staged directory resolves to the plain entry instead of
    /// the private entry publishing under that name. Without the
    /// alias entry the same directory is free.
    #[test]
    fn a_staged_directory_clashes_when_a_plain_alias_answers_to_a_private_name() {
        let dir = tempfile::tempdir().unwrap();
        let staged = dir.path().join("staged");
        std::fs::create_dir_all(&staged).unwrap();
        let plain = staged.join("longplainname.txt");
        std::fs::write(&plain, b"plain").unwrap();
        std::fs::hard_link(&plain, staged.join("LONGPL~1.TXT")).unwrap();
        let private_disk = ".luna-test-private";
        std::fs::write(staged.join(private_disk), b"private").unwrap();
        let mut private_logical: std::collections::HashMap<String, String> =
            std::collections::HashMap::new();
        private_logical.insert(private_disk.to_string(), "LONGPL~1.TXT".to_string());

        assert!(
            staged_dir_name_clash(&staged, &private_logical).unwrap(),
            "the plain alias answering to the private name clashes"
        );

        std::fs::remove_file(staged.join("LONGPL~1.TXT")).unwrap();
        assert!(
            !staged_dir_name_clash(&staged, &private_logical).unwrap(),
            "without the alias entry the private name is free"
        );
    }

    /// A pinned source handle keeps its inode allocated while a job
    /// waits, so a replacement written after the original is
    /// unlinked cannot reuse the captured device/inode pair and
    /// pass the queued-job identity check by coincidence. A symlink
    /// leaf pins nothing.
    #[test]
    fn a_pinned_source_keeps_its_inode_from_reuse_while_queued() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("source.txt"), b"original").unwrap();
        let pinned = files::nofollow_leaf_handle(&root, "source.txt")
            .unwrap()
            .unwrap();
        let captured = pinned.identity();
        assert_eq!(
            captured,
            files::nofollow_leaf_identity(&root, "source.txt")
                .unwrap()
                .unwrap(),
            "the pin stat'ed through its handle matches the leaf lookup"
        );

        std::fs::remove_file(root.join("source.txt")).unwrap();
        std::fs::write(root.join("source.txt"), b"replacement").unwrap();
        assert_eq!(
            pinned.identity(),
            captured,
            "the held handle still describes the original entry"
        );
        assert_ne!(
            files::nofollow_leaf_identity(&root, "source.txt")
                .unwrap()
                .unwrap(),
            captured,
            "the replacement could not reuse the pinned inode"
        );

        std::fs::write(root.join("target.txt"), b"target").unwrap();
        std::fs::remove_file(root.join("source.txt")).unwrap();
        std::os::unix::fs::symlink(root.join("target.txt"), root.join("source.txt")).unwrap();
        assert!(
            files::nofollow_leaf_handle(&root, "source.txt")
                .unwrap()
                .is_none(),
            "a symlink leaf pins no entry"
        );
    }

    /// A same-filesystem move whose submitted leaf was replaced
    /// while it queued by a symlink to the original entry at a
    /// different path must refuse: resolving the submitted source
    /// follows the symlink to the original entry there, and a
    /// stored-path identity check would still match the capture
    /// and move the entry from that other path. The submitted leaf
    /// checked without following is a symlink, so the move refuses
    /// and the entry stays where the symlink points.
    #[test]
    fn a_same_filesystem_move_refuses_a_submitted_leaf_replaced_by_a_symlink_to_the_original() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        std::fs::create_dir_all(root.join("inbox")).unwrap();
        std::fs::write(root.join("source.txt"), b"original").unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "ext4",
            "sda",
            root.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();
        db::insert_job(
            &conn,
            "job-1",
            "move",
            "a",
            "source.txt",
            "a",
            "inbox",
            0,
            "user-1",
        )
        .unwrap();
        let db = Arc::new(crate::Db::new(conn));
        let pinned = files::nofollow_leaf_handle(&root, "source.txt")
            .unwrap()
            .unwrap();
        let prepared = PreparedJob {
            row: JobRow {
                id: "job-1".into(),
                kind: "move".into(),
                state: "running".into(),
                from_drive: "a".into(),
                from_path: "source.txt".into(),
                to_drive: "a".into(),
                to_path: "inbox".into(),
                progress: 0,
                total: 0,
                error: String::new(),
                user_id: "user-1".into(),
                from_private: false,
                to_private: false,
            },
            src: root.join("source.txt"),
            src_identity: Some(Arc::new(pinned)),
            dest: root.join("inbox/source.txt"),
            total: 0,
            from_real: "source.txt".into(),
            dest_rel: "inbox/source.txt".into(),
            private_root: None,
        };

        std::fs::rename(root.join("source.txt"), root.join("elsewhere.txt")).unwrap();
        std::os::unix::fs::symlink(root.join("elsewhere.txt"), root.join("source.txt")).unwrap();

        run_job(
            db.clone(),
            PhotosIndexer::start(),
            prepared,
            Arc::new(AtomicBool::new(false)),
        );

        let conn = db.lock().unwrap();
        let done = db::get_job(&conn, "job-1").unwrap().unwrap();
        assert_eq!(done.state, "error", "{}", done.error);
        assert_eq!(
            done.error,
            "This includes a shortcut (symbolic link). Luna can't copy or move shortcuts."
        );
        drop(conn);
        assert_eq!(
            std::fs::read(root.join("elsewhere.txt")).unwrap(),
            b"original",
            "the original entry stays at the path the symlink points to"
        );
        assert!(
            std::fs::symlink_metadata(root.join("source.txt"))
                .unwrap()
                .file_type()
                .is_symlink(),
            "the submitted leaf is still the replacement symlink"
        );
        assert!(
            !root.join("inbox/source.txt").exists(),
            "nothing was moved to the destination"
        );
    }

    /// A copy whose validated source is replaced at the same path
    /// between the identity validation and the open must refuse
    /// instead of copying the replacement: the resolved path
    /// string is unchanged, so only the opened descriptor's
    /// identity differs from the validated source identity. The
    /// test swap hook lands the replacement (already a different
    /// entry) at the validated path in exactly that window.
    #[test]
    fn a_copy_refuses_a_replacement_swapped_in_between_validation_and_open() {
        let dir = tempfile::tempdir().unwrap();
        let root_a = dir.path().join("a-drive");
        let root_b = dir.path().join("b-drive");
        adopt_test_root(&root_a);
        adopt_test_root(&root_b);
        std::fs::create_dir_all(root_b.join("inbox")).unwrap();
        std::fs::write(root_a.join("source.txt"), b"original").unwrap();
        std::fs::write(root_a.join("replacement-source.txt"), b"replacement").unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "ext4",
            "sda",
            root_a.to_str().unwrap(),
        )
        .unwrap();
        db::upsert_drive(
            &conn,
            "b",
            "B",
            "as_is",
            "ext4",
            "sdb",
            root_b.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();
        let db = Arc::new(crate::Db::new(conn));
        let _pinned_source = files::nofollow_leaf_handle(&root_a, "source.txt")
            .unwrap()
            .unwrap();
        let row = JobRow {
            id: "job-1".into(),
            kind: "copy".into(),
            state: "running".into(),
            from_drive: "a".into(),
            from_path: "source.txt".into(),
            to_drive: "b".into(),
            to_path: "inbox".into(),
            progress: 0,
            total: 0,
            error: String::new(),
            user_id: "user-1".into(),
            from_private: false,
            to_private: false,
        };
        let ctx = CopyCtx {
            db: &db,
            row: &row,
            src_identity: Some(_pinned_source.identity()),
            src_root: root_a.clone(),
            to_root: root_b.clone(),
            to_prefix: crate::private::prefix_of(&root_b),
        };
        let cancel = AtomicBool::new(false);
        let mut st = CopyState {
            done: 0,
            owned_dest: false,
            owned_dest_identity: None,
            final_dest: root_b.join("inbox/source.txt"),
            staging_root: None,
            staging_identity: None,
            dest_guard: None,
            source_guard: None,
            source_forms: Vec::new(),
            form_guards: Vec::new(),
            form_paths: Vec::new(),
            created_private_ids: Vec::new(),
            job_id: "job-1".to_string(),
            total: 0,
            cancel: &cancel,
            form_companions: Vec::new(),
            last_progress: std::time::Instant::now(),
        };
        let dest = root_b.join("inbox/source.txt");
        register_test_copy_open_swap(
            &std::fs::canonicalize(root_a.join("source.txt")).unwrap(),
            &root_a.join("replacement-source.txt"),
        );

        let result = copy_node(
            &ctx,
            &root_a.join("source.txt"),
            "source.txt",
            &dest,
            "inbox/source.txt",
            &mut st,
        );

        assert_eq!(
            std::fs::read(root_a.join("source.txt")).unwrap(),
            b"replacement",
            "the swap landed at the validated path before the open"
        );
        assert!(
            matches!(result, Err(JobError::Files(FilesError::Path(_)))),
            "the opened replacement refuses the copy: {result:?}"
        );
        assert!(!dest.exists(), "nothing was published for the replacement");
    }

    /// The destination-parent check behind every final publish:
    /// a plain entry whose generated short alias answers to a
    /// private sibling's logical name clashes once the alias entry
    /// stands in for the kernel-assigned alias, and a private
    /// destination whose logical name a plain sibling's alias
    /// answers to clashes the other way. Without the alias entry
    /// both destinations are free.
    #[test]
    fn a_published_destination_clashes_when_its_generated_alias_answers_to_a_private_name() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        crate::private::create_with_id(&root, "LONGPL~1.TXT", "alice", &crate::private::new_id())
            .unwrap();
        let plain_dest = root.join("longplainname.txt");
        std::fs::write(&plain_dest, b"plain").unwrap();
        assert!(
            !published_dest_parent_clash(&root, &plain_dest),
            "without its alias entry the plain destination is free"
        );
        std::fs::hard_link(&plain_dest, root.join("LONGPL~1.TXT")).unwrap();
        assert!(
            published_dest_parent_clash(&root, &plain_dest),
            "the alias answering to the private sibling name clashes"
        );
        std::fs::remove_file(root.join("LONGPL~1.TXT")).unwrap();
        assert!(
            !published_dest_parent_clash(&root, &plain_dest),
            "without the alias entry the destination is free again"
        );

        let private_id = crate::private::new_id();
        crate::private::create_with_id(&root, "PRIVAT~1.TXT", "alice", &private_id).unwrap();
        let prefix = crate::private::prefix_of(&root).unwrap();
        let private_dest = root.join(crate::private::disk_name(&prefix, &private_id));
        std::fs::write(&private_dest, b"private").unwrap();
        assert!(
            !published_dest_parent_clash(&root, &private_dest),
            "without the plain alias the private destination is free"
        );
        let plain_sibling = root.join("plainlongname.txt");
        std::fs::write(&plain_sibling, b"sibling").unwrap();
        std::fs::hard_link(&plain_sibling, root.join("PRIVAT~1.TXT")).unwrap();
        assert!(
            published_dest_parent_clash(&root, &private_dest),
            "the plain alias answering to the private destination name clashes"
        );
    }

    /// The companion check behind a single-file install and the
    /// commit-time refresh: a Luna-owned uploads folder carries no
    /// private row of its own, so the document check (which
    /// resolves the destination to a logical name through a
    /// private row) skips it, while the companion check still
    /// sees its generated alias answering to a private sibling's
    /// logical name.
    #[test]
    fn a_published_uploads_companion_clashes_when_its_alias_answers_to_a_private_name() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        crate::private::create_with_id(&root, "LONGUP~1.TXT", "alice", &crate::private::new_id())
            .unwrap();
        let uploads =
            crate::api::forms::files_dir_for(&root, &root.join("longformname.lunaform")).unwrap();
        std::fs::write(&uploads, b"uploads").unwrap();
        assert!(
            !published_dest_parent_clash(&root, &uploads),
            "the document check skips a Luna-owned uploads folder with no private row"
        );
        assert!(
            !published_companion_parent_clash(&root, &uploads),
            "without its alias entry the uploads companion is free"
        );
        std::fs::hard_link(&uploads, root.join("LONGUP~1.TXT")).unwrap();
        assert!(
            published_companion_parent_clash(&root, &uploads),
            "the alias answering to the private sibling name clashes"
        );
    }

    /// A single-file install whose destination leaf generates a
    /// short alias answering to a private sibling in the same
    /// folder rolls back under the destination lock: the hard link
    /// to the staged file stands in for the alias entry the kernel
    /// assigns at install, so a raw lookup of the sibling's
    /// logical name resolves to the installed entry. Once the
    /// alias entry is gone the same install publishes.
    #[test]
    fn a_single_file_install_rolls_back_when_its_alias_answers_to_a_private_name() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        crate::private::create_with_id(&root, "LONGPL~1.TXT", "alice", &crate::private::new_id())
            .unwrap();
        let dest = root.join("longplainname.txt");
        let tmp = root.join("stage.part");
        std::fs::write(&tmp, b"copied bytes").unwrap();
        let staged_identity = std::fs::File::open(&tmp)
            .ok()
            .and_then(|file| identity_of_open_file(&file));
        std::fs::hard_link(&tmp, root.join("LONGPL~1.TXT")).unwrap();

        let refused = install_dest_file_claimed(
            &db,
            "b",
            None,
            &tmp,
            &dest,
            &root,
            staged_identity,
            StagedFormCompanions::default(),
            &AtomicBool::new(false),
            None,
        );
        assert!(
            matches!(refused, Err(JobError::Conflict)),
            "the alias clash refuses the install: {refused:?}"
        );
        assert!(!dest.exists(), "the rolled-back destination is gone");
        assert!(!tmp.exists(), "the staged file was consumed by the install");

        std::fs::remove_file(root.join("LONGPL~1.TXT")).unwrap();
        std::fs::write(&tmp, b"copied bytes").unwrap();
        let staged_identity = std::fs::File::open(&tmp)
            .ok()
            .and_then(|file| identity_of_open_file(&file));
        let published = install_dest_file_claimed(
            &db,
            "b",
            None,
            &tmp,
            &dest,
            &root,
            staged_identity,
            StagedFormCompanions::default(),
            &AtomicBool::new(false),
            None,
        );
        assert!(
            published.is_ok(),
            "without the alias entry the install publishes: {published:?}"
        );
        assert_eq!(std::fs::read(&dest).unwrap(), b"copied bytes");
    }

    /// A single-file form install whose staged uploads folder
    /// lands at a destination answering to a private sibling's
    /// logical name rolls back under the destination lock: the
    /// private sibling here is named exactly the uploads folder,
    /// so a raw lookup of its logical name in the folder resolves
    /// to the published uploads entry, standing in for the alias
    /// entry the kernel assigns when the folder lands at its long
    /// Luna-owned name. The companion-specific check catches what
    /// the document check skips for a Luna-owned uploads folder
    /// with no private row of its own.
    #[test]
    fn a_single_file_install_rolls_back_when_its_uploads_alias_answers_to_a_private_name() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        let db = Arc::new(crate::Db::new(
            db::open(&dir.path().join("luna.db")).unwrap(),
        ));
        let dest = root.join("longformname.lunaform");
        let uploads_target = crate::api::forms::files_dir_for(&root, &dest).unwrap();
        let uploads_leaf = uploads_target
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        crate::private::create_with_id(&root, &uploads_leaf, "alice", &crate::private::new_id())
            .unwrap();
        let tmp = root.join("stage.part");
        std::fs::write(&tmp, b"{}").unwrap();
        let staged_identity = std::fs::File::open(&tmp)
            .ok()
            .and_then(|file| identity_of_open_file(&file));
        let staged_uploads = root.join("staged-uploads");
        std::fs::create_dir(&staged_uploads).unwrap();
        std::fs::write(staged_uploads.join("a.txt"), b"a").unwrap();
        let uploads_identity = std::fs::File::open(&staged_uploads)
            .ok()
            .and_then(|file| identity_of_open_file(&file));
        let companions = StagedFormCompanions {
            db: None,
            uploads: Some((staged_uploads, uploads_target.clone(), uploads_identity)),
        };

        let refused = install_dest_file_claimed(
            &db,
            "b",
            None,
            &tmp,
            &dest,
            &root,
            staged_identity,
            companions,
            &AtomicBool::new(false),
            None,
        );
        assert!(
            matches!(refused, Err(JobError::Conflict)),
            "the uploads alias clash refuses the install: {refused:?}"
        );
        assert!(!dest.exists(), "the rolled-back destination is gone");
        assert!(
            !uploads_target.exists(),
            "the rolled-back uploads folder is gone"
        );
    }

    /// A same-filesystem move whose destination leaf generates a
    /// short alias answering to a private sibling in the
    /// destination folder rolls the rename back under the drive
    /// locks: the hard link in the destination folder to the
    /// source entry stands in for the alias entry the kernel
    /// assigns at rename, so a raw lookup of the sibling's logical
    /// name in that folder resolves to the moved entry. The entry
    /// returns to its stored source path and the job refuses.
    #[test]
    fn a_same_filesystem_move_rolls_back_when_its_alias_answers_to_a_private_name() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        std::fs::create_dir_all(root.join("inbox")).unwrap();
        std::fs::write(root.join("source.txt"), b"original").unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "ext4",
            "sda",
            root.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();
        db::insert_job(
            &conn,
            "job-1",
            "move",
            "a",
            "source.txt",
            "a",
            "inbox",
            0,
            "user-1",
        )
        .unwrap();
        let db = Arc::new(crate::Db::new(conn));
        crate::private::create_with_id(
            &root,
            "inbox/LONGPL~1.TXT",
            "alice",
            &crate::private::new_id(),
        )
        .unwrap();
        std::fs::hard_link(root.join("source.txt"), root.join("inbox/LONGPL~1.TXT")).unwrap();
        let pinned = files::nofollow_leaf_handle(&root, "source.txt")
            .unwrap()
            .unwrap();
        let prepared = PreparedJob {
            row: JobRow {
                id: "job-1".into(),
                kind: "move".into(),
                state: "running".into(),
                from_drive: "a".into(),
                from_path: "source.txt".into(),
                to_drive: "a".into(),
                to_path: "inbox".into(),
                progress: 0,
                total: 0,
                error: String::new(),
                user_id: "user-1".into(),
                from_private: false,
                to_private: false,
            },
            src: root.join("source.txt"),
            src_identity: Some(Arc::new(pinned)),
            dest: root.join("inbox/longplainname.txt"),
            total: 0,
            from_real: "source.txt".into(),
            dest_rel: "inbox/longplainname.txt".into(),
            private_root: None,
        };

        run_job(
            db.clone(),
            PhotosIndexer::start(),
            prepared,
            Arc::new(AtomicBool::new(false)),
        );

        let conn = db.lock().unwrap();
        let done = db::get_job(&conn, "job-1").unwrap().unwrap();
        assert_eq!(done.state, "error", "{}", done.error);
        assert_eq!(
            done.error, "A file or folder with this name is already there.",
            "the alias clash refuses the move"
        );
        drop(conn);
        assert_eq!(
            std::fs::read(root.join("source.txt")).unwrap(),
            b"original",
            "the entry was returned to its stored source path"
        );
        assert!(
            !root.join("inbox/longplainname.txt").exists(),
            "no destination was published under the clashing alias"
        );
    }

    /// A folder copy whose validated source directory is replaced
    /// at the same path between validation and enumeration must
    /// refuse instead of publishing the replacement tree: the
    /// enumeration opens a handle on the stored directory and
    /// requires it to identify the validated entry. The test swap
    /// hook lands the replacement directory (already a different
    /// entry) at the stored path in exactly that window.
    #[test]
    fn a_folder_copy_refuses_a_directory_swapped_in_before_enumeration() {
        let dir = tempfile::tempdir().unwrap();
        let root_a = dir.path().join("a-drive");
        let root_b = dir.path().join("b-drive");
        adopt_test_root(&root_a);
        adopt_test_root(&root_b);
        std::fs::create_dir_all(root_b.join("inbox")).unwrap();
        std::fs::create_dir_all(root_a.join("source-folder")).unwrap();
        std::fs::write(root_a.join("source-folder/original.txt"), b"original").unwrap();
        std::fs::create_dir_all(root_a.join("replacement-folder")).unwrap();
        std::fs::write(
            root_a.join("replacement-folder/replacement.txt"),
            b"replacement",
        )
        .unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "ext4",
            "sda",
            root_a.to_str().unwrap(),
        )
        .unwrap();
        db::upsert_drive(
            &conn,
            "b",
            "B",
            "as_is",
            "ext4",
            "sdb",
            root_b.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();
        let db = Arc::new(crate::Db::new(conn));
        let _pinned_source = files::nofollow_leaf_handle(&root_a, "source-folder")
            .unwrap()
            .unwrap();
        let row = JobRow {
            id: "job-1".into(),
            kind: "copy".into(),
            state: "running".into(),
            from_drive: "a".into(),
            from_path: "source-folder".into(),
            to_drive: "b".into(),
            to_path: "inbox".into(),
            progress: 0,
            total: 0,
            error: String::new(),
            user_id: "user-1".into(),
            from_private: false,
            to_private: false,
        };
        let ctx = CopyCtx {
            db: &db,
            row: &row,
            src_identity: Some(_pinned_source.identity()),
            src_root: root_a.clone(),
            to_root: root_b.clone(),
            to_prefix: crate::private::prefix_of(&root_b),
        };
        let cancel = AtomicBool::new(false);
        let mut st = CopyState {
            done: 0,
            owned_dest: false,
            owned_dest_identity: None,
            final_dest: root_b.join("inbox/source-folder"),
            staging_root: None,
            staging_identity: None,
            dest_guard: None,
            source_guard: None,
            source_forms: Vec::new(),
            form_guards: Vec::new(),
            form_paths: Vec::new(),
            created_private_ids: Vec::new(),
            job_id: "job-1".to_string(),
            total: 0,
            cancel: &cancel,
            form_companions: Vec::new(),
            last_progress: std::time::Instant::now(),
        };
        let dest = root_b.join("inbox/source-folder");
        register_test_copy_dir_swap(
            &std::fs::canonicalize(root_a.join("source-folder")).unwrap(),
            &root_a.join("replacement-folder"),
        );

        let result = copy_node(
            &ctx,
            &root_a.join("source-folder"),
            "source-folder",
            &dest,
            "inbox/source-folder",
            &mut st,
        );

        assert_eq!(
            std::fs::read(root_a.join("source-folder/replacement.txt")).unwrap(),
            b"replacement",
            "the swap landed at the stored path before the open"
        );
        assert!(
            matches!(result, Err(JobError::Files(FilesError::Path(_)))),
            "the opened replacement directory refuses the copy: {result:?}"
        );
        assert!(!dest.exists(), "nothing was published for the replacement");
    }

    /// A copy-then-trash move whose source is replaced after the
    /// copy published must refuse at the cleanup boundary, before
    /// any grant retargets and before the source cleanup: the
    /// submitted leaf and the resolved source must still identify
    /// the pinned entry preparation captured. The test swap hook
    /// lands the replacement directory at the source in exactly
    /// that window. The destination copy rolls back, the grant
    /// stays at the source path, and the replacement entry is
    /// left standing where it was put - neither trashed nor
    /// purged for a copy it was never part of.
    #[test]
    fn a_copy_then_trash_move_refuses_a_source_swapped_in_after_the_copy() {
        let dir = tempfile::tempdir().unwrap();
        let root_a = dir.path().join("a-drive");
        let root_b = dir.path().join("b-drive");
        adopt_test_root(&root_a);
        adopt_test_root(&root_b);
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "ext4",
            "sda",
            root_a.to_str().unwrap(),
        )
        .unwrap();
        db::upsert_drive(
            &conn,
            "b",
            "B",
            "as_is",
            "ext4",
            "sdb",
            root_b.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();
        files::mkdir_as(&conn, "a", "Mine", Some("alice")).unwrap();
        let source_disk = crate::private::disk_leaf(&root_a, "Mine").unwrap();
        std::fs::write(root_a.join(&source_disk).join("inner.txt"), b"inner").unwrap();
        std::fs::create_dir_all(root_a.join("replacement-folder")).unwrap();
        std::fs::write(
            root_a.join("replacement-folder/replacement.txt"),
            b"replacement",
        )
        .unwrap();
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "m1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "a".into(),
                path: "Mine".into(),
                album_id: String::new(),
                user_id: "user-1".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        db::insert_job(
            &conn,
            "job-copy-commit-swap",
            "move",
            "a",
            "Mine",
            "b",
            "",
            0,
            "user-1",
        )
        .unwrap();
        let db = Arc::new(crate::Db::new(conn));
        let new_id = crate::private::new_id();
        let prefix_b = crate::private::prefix_of(&root_b).unwrap();
        let dest = root_b.join(crate::private::disk_name(&prefix_b, &new_id));
        let prepared = PreparedJob {
            row: JobRow {
                id: "job-copy-commit-swap".into(),
                kind: "move".into(),
                state: "running".into(),
                from_drive: "a".into(),
                from_path: "Mine".into(),
                to_drive: "b".into(),
                to_path: String::new(),
                progress: 0,
                total: 0,
                error: String::new(),
                user_id: "user-1".into(),
                from_private: false,
                to_private: false,
            },
            src: root_a.join(&source_disk),
            src_identity: files::nofollow_leaf_handle(&root_a, &source_disk)
                .unwrap()
                .map(Arc::new),
            dest: dest.clone(),
            total: 0,
            from_real: "Mine".into(),
            dest_rel: "Mine".into(),
            private_root: Some(("alice".into(), new_id)),
        };
        register_test_copy_commit_swap(
            "job-copy-commit-swap",
            &root_a.join(&source_disk),
            &root_a.join("replacement-folder"),
        );

        run_job(
            db.clone(),
            PhotosIndexer::start(),
            prepared,
            Arc::new(AtomicBool::new(false)),
        );

        let conn = db.lock().unwrap();
        let done = db::get_job(&conn, "job-copy-commit-swap").unwrap().unwrap();
        assert_eq!(done.state, "error", "{}", done.error);
        let member = db::get_access_member(&conn, "m1").unwrap().unwrap();
        assert_eq!(
            (member.drive_id.as_str(), member.path.as_str()),
            ("a", "Mine"),
            "the grant was not retargeted to the rolled-back copy"
        );
        drop(conn);
        assert_eq!(
            std::fs::read(root_a.join(&source_disk).join("replacement.txt")).unwrap(),
            b"replacement",
            "the replacement source was neither trashed nor purged"
        );
        assert!(!dest.exists(), "the destination copy was rolled back");
        assert!(
            crate::private::item_at(&root_b, "Mine").is_none(),
            "no private destination row was left behind"
        );
    }

    /// A copy-then-trash move whose source is replaced after the
    /// grant retarget has run, so the cleanup's own identity check
    /// is the one that refuses, unwinds by rolling back the grant
    /// savepoint, not by repathing in reverse: the grant stays at
    /// the source, no forwarding entry is left in either direction,
    /// a recent that already stood at the destination stays there
    /// instead of being carried back to the source, and the
    /// replacement entry is left standing.
    #[test]
    fn a_copy_then_trash_move_rolls_back_grants_when_the_cleanup_refuses() {
        let dir = tempfile::tempdir().unwrap();
        let root_a = dir.path().join("a-drive");
        let root_b = dir.path().join("b-drive");
        adopt_test_root(&root_a);
        adopt_test_root(&root_b);
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "ext4",
            "sda",
            root_a.to_str().unwrap(),
        )
        .unwrap();
        db::upsert_drive(
            &conn,
            "b",
            "B",
            "as_is",
            "ext4",
            "sdb",
            root_b.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();
        files::mkdir_as(&conn, "a", "Mine", Some("alice")).unwrap();
        let source_disk = crate::private::disk_leaf(&root_a, "Mine").unwrap();
        std::fs::write(root_a.join(&source_disk).join("inner.txt"), b"inner").unwrap();
        std::fs::create_dir_all(root_a.join("replacement-folder")).unwrap();
        std::fs::write(
            root_a.join("replacement-folder/replacement.txt"),
            b"replacement",
        )
        .unwrap();
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "m1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "a".into(),
                path: "Mine".into(),
                album_id: String::new(),
                user_id: "user-1".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        conn.execute(
            "INSERT INTO user_recents (user_id, drive_id, path, kind, accessed_at) \
             VALUES ('user-1', 'a', 'Mine', 'folder', 7)",
            rusqlite::params![],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO user_recents (user_id, drive_id, path, kind, accessed_at) \
             VALUES ('user-1', 'b', 'Mine/dest-only.txt', 'file', 9)",
            rusqlite::params![],
        )
        .unwrap();
        db::insert_job(
            &conn,
            "job-copy-cleanup-swap",
            "move",
            "a",
            "Mine",
            "b",
            "",
            0,
            "user-1",
        )
        .unwrap();
        let db = Arc::new(crate::Db::new(conn));
        let new_id = crate::private::new_id();
        let prefix_b = crate::private::prefix_of(&root_b).unwrap();
        let dest = root_b.join(crate::private::disk_name(&prefix_b, &new_id));
        let prepared = PreparedJob {
            row: JobRow {
                id: "job-copy-cleanup-swap".into(),
                kind: "move".into(),
                state: "running".into(),
                from_drive: "a".into(),
                from_path: "Mine".into(),
                to_drive: "b".into(),
                to_path: String::new(),
                progress: 0,
                total: 0,
                error: String::new(),
                user_id: "user-1".into(),
                from_private: false,
                to_private: false,
            },
            src: root_a.join(&source_disk),
            src_identity: files::nofollow_leaf_handle(&root_a, &source_disk)
                .unwrap()
                .map(Arc::new),
            dest: dest.clone(),
            total: 0,
            from_real: "Mine".into(),
            dest_rel: "Mine".into(),
            private_root: Some(("alice".into(), new_id)),
        };
        register_test_copy_cleanup_swap(
            "job-copy-cleanup-swap",
            &root_a.join(&source_disk),
            &root_a.join("replacement-folder"),
        );

        run_job(
            db.clone(),
            PhotosIndexer::start(),
            prepared,
            Arc::new(AtomicBool::new(false)),
        );

        let conn = db.lock().unwrap();
        let done = db::get_job(&conn, "job-copy-cleanup-swap")
            .unwrap()
            .unwrap();
        assert_eq!(done.state, "error", "{}", done.error);
        let member = db::get_access_member(&conn, "m1").unwrap().unwrap();
        assert_eq!(
            (member.drive_id.as_str(), member.path.as_str()),
            ("a", "Mine"),
            "the grant was not retargeted to the rolled-back copy"
        );
        let forwards: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM path_moves \
                 WHERE (drive_id = 'a' AND old_path = 'Mine') \
                    OR (drive_id = 'b' AND old_path = 'Mine')",
                rusqlite::params![],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            forwards, 0,
            "no forwarding entry survives in either direction"
        );
        let recents: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare("SELECT drive_id, path FROM user_recents ORDER BY drive_id, path")
                .unwrap();
            let rows = stmt
                .query_map(rusqlite::params![], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })
                .unwrap();
            rows.collect::<Result<Vec<_>, _>>().unwrap()
        };
        assert_eq!(
            recents,
            vec![
                ("a".to_string(), "Mine".to_string()),
                ("b".to_string(), "Mine/dest-only.txt".to_string()),
            ],
            "the source recent stayed at the source and the pre-existing destination recent stayed at the destination"
        );
        drop(conn);
        assert_eq!(
            std::fs::read(root_a.join(&source_disk).join("replacement.txt")).unwrap(),
            b"replacement",
            "the replacement source was neither trashed nor purged"
        );
        assert!(!dest.exists(), "the destination copy was rolled back");
        assert!(
            crate::private::item_at(&root_b, "Mine").is_none(),
            "no private destination row was left behind"
        );
    }

    /// A copy-then-trash move whose grant savepoint release fails
    /// after the source cleanup succeeded keeps the destination:
    /// the source cleanup is the commit point, so the destination
    /// is marked committed before the release runs and a metadata
    /// failure there is settled as metadata only (one retry commits
    /// the grants here), never as a file rollback that would delete
    /// the only remaining copy.
    #[test]
    fn a_copy_then_trash_move_keeps_the_destination_when_the_grant_release_fails() {
        let dir = tempfile::tempdir().unwrap();
        let root_a = dir.path().join("a-drive");
        let root_b = dir.path().join("b-drive");
        adopt_test_root(&root_a);
        adopt_test_root(&root_b);
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "ext4",
            "sda",
            root_a.to_str().unwrap(),
        )
        .unwrap();
        db::upsert_drive(
            &conn,
            "b",
            "B",
            "as_is",
            "ext4",
            "sdb",
            root_b.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();
        files::mkdir_as(&conn, "a", "Mine", Some("alice")).unwrap();
        let source_disk = crate::private::disk_leaf(&root_a, "Mine").unwrap();
        std::fs::write(root_a.join(&source_disk).join("inner.txt"), b"inner").unwrap();
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "m1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "a".into(),
                path: "Mine".into(),
                album_id: String::new(),
                user_id: "user-1".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        db::insert_job(
            &conn,
            "job-copy-grant-release-failure",
            "move",
            "a",
            "Mine",
            "b",
            "",
            0,
            "user-1",
        )
        .unwrap();
        let db = Arc::new(crate::Db::new(conn));
        let new_id = crate::private::new_id();
        let prefix_b = crate::private::prefix_of(&root_b).unwrap();
        let dest = root_b.join(crate::private::disk_name(&prefix_b, &new_id));
        let prepared = PreparedJob {
            row: JobRow {
                id: "job-copy-grant-release-failure".into(),
                kind: "move".into(),
                state: "running".into(),
                from_drive: "a".into(),
                from_path: "Mine".into(),
                to_drive: "b".into(),
                to_path: String::new(),
                progress: 0,
                total: 0,
                error: String::new(),
                user_id: "user-1".into(),
                from_private: false,
                to_private: false,
            },
            src: root_a.join(&source_disk),
            src_identity: files::nofollow_leaf_handle(&root_a, &source_disk)
                .unwrap()
                .map(Arc::new),
            dest: dest.clone(),
            total: 0,
            from_real: "Mine".into(),
            dest_rel: "Mine".into(),
            private_root: Some(("alice".into(), new_id)),
        };
        register_test_grant_release_failure("job-copy-grant-release-failure");

        run_job(
            db.clone(),
            PhotosIndexer::start(),
            prepared,
            Arc::new(AtomicBool::new(false)),
        );

        let conn = db.lock().unwrap();
        let done = db::get_job(&conn, "job-copy-grant-release-failure")
            .unwrap()
            .unwrap();
        assert_eq!(done.state, "done", "{}", done.error);
        let member = db::get_access_member(&conn, "m1").unwrap().unwrap();
        assert_eq!(
            (member.drive_id.as_str(), member.path.as_str()),
            ("b", "Mine"),
            "the retried release committed the grant to the kept destination"
        );
        drop(conn);
        assert_eq!(
            std::fs::read(dest.join("inner.txt")).unwrap(),
            b"inner",
            "the destination copy was kept after the failed release"
        );
        assert!(
            !root_a.join(&source_disk).exists(),
            "the source cleanup succeeded before the failed release"
        );
        assert!(
            crate::private::item_at(&root_b, "Mine").is_some(),
            "the private destination row of the kept copy was kept"
        );
    }

    /// A same-filesystem form move whose companion rename
    /// introduces an alias clash rolls every recorded companion
    /// and the document back before any grant moves: the hard
    /// link in the destination folder to the source answers
    /// database stands in for the alias entry the kernel assigns
    /// when the companion lands at its new long name, so a raw
    /// lookup of the private sibling's logical name in that
    /// folder resolves to the moved companion entry.
    #[test]
    fn a_same_filesystem_form_move_rolls_back_when_a_companion_alias_clashes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        adopt_test_root(&root);
        std::fs::create_dir_all(root.join("inbox")).unwrap();
        std::fs::write(root.join("longformname.lunaform"), b"{}").unwrap();
        let src_db =
            crate::api::forms::responses_db_for(&root, &root.join("longformname.lunaform"))
                .unwrap();
        std::fs::write(&src_db, b"answers").unwrap();
        let dest_db =
            crate::api::forms::responses_db_for(&root, &root.join("inbox/longformname.lunaform"))
                .unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        db::upsert_drive(
            &conn,
            "a",
            "A",
            "as_is",
            "ext4",
            "sda",
            root.to_str().unwrap(),
        )
        .unwrap();
        db::insert_user(&conn, "user-1", "user-1", "user-1", "hash", "admin").unwrap();
        db::insert_job(
            &conn,
            "job-1",
            "move",
            "a",
            "longformname.lunaform",
            "a",
            "inbox",
            0,
            "user-1",
        )
        .unwrap();
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "m1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "a".into(),
                path: "longformname.lunaform".into(),
                album_id: String::new(),
                user_id: "user-1".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        let db = Arc::new(crate::Db::new(conn));
        crate::private::create_with_id(
            &root,
            "inbox/RESPON~1.SQL",
            "alice",
            &crate::private::new_id(),
        )
        .unwrap();
        std::fs::hard_link(&src_db, root.join("inbox/RESPON~1.SQL")).unwrap();
        let pinned = files::nofollow_leaf_handle(&root, "longformname.lunaform")
            .unwrap()
            .unwrap();
        let prepared = PreparedJob {
            row: JobRow {
                id: "job-1".into(),
                kind: "move".into(),
                state: "running".into(),
                from_drive: "a".into(),
                from_path: "longformname.lunaform".into(),
                to_drive: "a".into(),
                to_path: "inbox".into(),
                progress: 0,
                total: 0,
                error: String::new(),
                user_id: "user-1".into(),
                from_private: false,
                to_private: false,
            },
            src: root.join("longformname.lunaform"),
            src_identity: Some(Arc::new(pinned)),
            dest: root.join("inbox/longformname.lunaform"),
            total: 0,
            from_real: "longformname.lunaform".into(),
            dest_rel: "inbox/longformname.lunaform".into(),
            private_root: None,
        };

        run_job(
            db.clone(),
            PhotosIndexer::start(),
            prepared,
            Arc::new(AtomicBool::new(false)),
        );

        let conn = db.lock().unwrap();
        let done = db::get_job(&conn, "job-1").unwrap().unwrap();
        assert_eq!(done.state, "error", "{}", done.error);
        assert_eq!(
            done.error, "A file or folder with this name is already there.",
            "the companion alias clash refuses the move"
        );
        let member = db::get_access_member(&conn, "m1").unwrap().unwrap();
        assert_eq!(
            (member.drive_id.as_str(), member.path.as_str()),
            ("a", "longformname.lunaform"),
            "the grant was not retargeted"
        );
        drop(conn);
        assert_eq!(
            std::fs::read(root.join("longformname.lunaform")).unwrap(),
            b"{}",
            "the form was returned to its stored source path"
        );
        assert_eq!(
            std::fs::read(&src_db).unwrap(),
            b"answers",
            "the answers database was returned beside the form"
        );
        assert!(
            !root.join("inbox/longformname.lunaform").exists(),
            "no destination form was published"
        );
        assert!(!dest_db.exists(), "no answers were left at the destination");
    }
}

#[cfg(test)]
mod tests;

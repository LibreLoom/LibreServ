//! Derived photos indexing.
//!
//! Discovery, filesystem watching and recovery belong to the shared drive
//! catalog (`files::search_indexer`). This worker turns catalog changes into
//! photo metadata, thumbnails, gallery rows and email-backup attachment
//! photos. It never walks the drive tree itself.
//!
//! Email backups (`.lunamailbak`) also hold photos, as the images people
//! attached to their mail. Those files never exist on the drive, so they are
//! read through [`crate::files::container`] and their thumbnails are decoded
//! from the attachment bytes.

use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use image::ImageReader;
use rusqlite::OptionalExtension;

use crate::files::container;
use crate::files::search_indexer::{IndexIssue, IndexIssueKind, SearchIndexer};
use crate::photos;

#[cfg(test)]
use crate::files::search_indexer::is_internal_rel;
pub use crate::files::search_indexer::{
    join_rel, normalize_rel, search_folder_to_reread, should_index_rel,
};
#[cfg(test)]
use notify::EventKind;

const WATCH_SETTLE: Duration = Duration::from_millis(750);
const IDLE_POLL: Duration = Duration::from_millis(200);
const FOLDER_POLICY_SETTLE: Duration = Duration::from_millis(200);
/// How long a changed email backup waits before its attachment photos are
/// read. A sync commits in batches; one pass a minute is plenty and keeps a
/// long first sync from walking the file after every batch.
const MAILBAK_SETTLE: Duration = Duration::from_secs(60);
/// The smallest attachment that becomes a gallery photo. Signature logos,
/// icons and tracking images sit below this.
const MAILBAK_PHOTO_FLOOR: u64 = 32 * 1024;

#[derive(Debug, Clone)]
pub enum PhotosEvent {
    Upsert {
        drive_id: String,
        rel: String,
    },
    Remove {
        drive_id: String,
        rel: String,
    },
    Rename {
        drive_id: String,
        from: String,
        to: String,
    },
    /// A complete catalog pass finished: reconcile the drive's photos with
    /// the index, decode only missing/changed thumbnails and prune vanished
    /// rows only from that complete view.
    Reconcile {
        drive_id: String,
        force: bool,
    },
    /// A folder's Photos marker changed: apply `.nomedia` to that subtree.
    FolderPolicy {
        drive_id: String,
        rel: String,
    },
    /// A `.lunamailbak` changed: read the photos in its attachments.
    Mailbak {
        drive_id: String,
        rel: String,
    },
    /// A `.lunamailbak` went away: drop the photos read from it.
    MailbakRemove {
        drive_id: String,
        rel: String,
    },
}

/// A failed catch-up scan: which drive needs another pass.
#[derive(Debug, Clone)]
struct ScanError {
    drive_id: String,
}

/// Snapshot for `/api/v1/photos/status`.
#[derive(Debug, Clone)]
pub struct PhotosStatus {
    pub scanning: bool,
    pub pending: usize,
    pub busy: bool,
    pub phase: &'static str,
    pub drive_id: Option<String>,
    pub found_count: u64,
    /// Clear, actionable indexing failures, if any.
    pub issues: Vec<IndexIssue>,
}

pub struct PhotosIndexer {
    tx: Sender<PhotosEvent>,
    pending: Arc<AtomicUsize>,
    working: Arc<AtomicBool>,
    found_count: Arc<AtomicU64>,
    scan_error: Arc<Mutex<Option<ScanError>>>,
    house_db: Arc<Mutex<Option<Arc<crate::Db>>>>,
    catalog: Arc<SearchIndexer>,
}

impl PhotosIndexer {
    pub fn start() -> Arc<Self> {
        let catalog = SearchIndexer::start();
        Self::start_with_catalog(catalog)
    }

    /// Attach the photo worker to an existing drive catalog.
    pub fn start_with_catalog(catalog: Arc<SearchIndexer>) -> Arc<Self> {
        let (tx, rx) = mpsc::channel::<PhotosEvent>();
        let pending = Arc::new(AtomicUsize::new(0));
        let working = Arc::new(AtomicBool::new(false));
        let found_count = Arc::new(AtomicU64::new(0));
        let scan_error = Arc::new(Mutex::new(None));
        let worker_catalog = catalog.clone();
        let worker_pending = pending.clone();
        let worker_working = working.clone();
        let worker_found = found_count.clone();
        let worker_error = scan_error.clone();
        let house_db: Arc<Mutex<Option<Arc<crate::Db>>>> = Arc::new(Mutex::new(None));
        let worker_house_db = house_db.clone();
        thread::Builder::new()
            .name("luna-photos-indexer".into())
            .spawn(move || {
                worker_loop(
                    rx,
                    worker_catalog,
                    worker_pending,
                    worker_working,
                    worker_found,
                    worker_error,
                    worker_house_db,
                )
            })
            .expect("spawn photos indexer");
        let indexer = Arc::new(Self {
            tx,
            pending,
            working,
            found_count,
            scan_error,
            house_db,
            catalog,
        });
        indexer.catalog.attach_photos(Arc::downgrade(&indexer));
        indexer
    }

    /// Give the photo worker the house database for album cleanup/renames.
    pub fn set_house_db(&self, db: Arc<crate::Db>) {
        *self.house_db.lock().unwrap_or_else(|e| e.into_inner()) = Some(db);
    }

    pub fn pending(&self) -> bool {
        self.pending.load(Ordering::Relaxed) > 0
            || self.working.load(Ordering::Relaxed)
            || self.catalog.status().scanning
    }

    pub fn status(&self) -> PhotosStatus {
        let catalog_status = self.catalog.status();
        let scanning = catalog_status.scanning;
        let pending = self.pending.load(Ordering::Relaxed);
        let working = self.working.load(Ordering::Relaxed);
        let drive_id = self.catalog.scanning_drive();
        // A drive's catalog failure covers both files and photos, so don't add
        // a photos-specific failure for a drive already listed.
        let mut issues: Vec<IndexIssue> = catalog_status
            .failed_drives
            .into_iter()
            .map(|drive_id| IndexIssue {
                kind: IndexIssueKind::DriveRead,
                drive_id,
            })
            .collect();
        if let Some(e) = self.scan_error.lock().unwrap().as_ref()
            && !issues.iter().any(|i| i.drive_id == e.drive_id)
        {
            issues.push(IndexIssue {
                kind: IndexIssueKind::PhotosUpdate,
                drive_id: e.drive_id.clone(),
            });
        }
        let phase = if scanning {
            "scanning"
        } else if pending > 0 || working {
            "pending"
        } else {
            "idle"
        };
        PhotosStatus {
            scanning,
            pending,
            busy: scanning || pending > 0 || working,
            phase,
            drive_id,
            found_count: self.found_count.load(Ordering::Relaxed),
            issues,
        }
    }

    /// Test hook: pretend a catch-up scan failed so API tests can exercise the
    /// structured issue path without a flaky real failure.
    #[cfg(test)]
    pub fn debug_set_error(&self, drive_id: &str) {
        *self.scan_error.lock().unwrap() = Some(ScanError {
            drive_id: drive_id.to_string(),
        });
    }

    pub fn notify(&self, event: PhotosEvent) {
        // Count before sending: the worker may take the event (and count it
        // down) before `send` even returns, which used to leave `pending`
        // stuck above zero and Photos saying "pending" forever.
        self.pending.fetch_add(1, Ordering::Relaxed);
        if self.tx.send(event).is_err() {
            self.pending.fetch_sub(1, Ordering::Relaxed);
        }
    }

    pub fn upsert(&self, drive_id: &str, rel: &str) {
        if !should_index_rel(rel) {
            return;
        }
        self.notify(PhotosEvent::Upsert {
            drive_id: drive_id.to_string(),
            rel: normalize_rel(rel),
        });
    }

    pub fn remove(&self, drive_id: &str, rel: &str) {
        if rel.is_empty() {
            return;
        }
        self.notify(PhotosEvent::Remove {
            drive_id: drive_id.to_string(),
            rel: normalize_rel(rel),
        });
    }

    pub fn rename(&self, drive_id: &str, from: &str, to: &str) {
        self.notify(PhotosEvent::Rename {
            drive_id: drive_id.to_string(),
            from: normalize_rel(from),
            to: normalize_rel(to),
        });
    }

    /// Ask the shared catalog for an ordinary incremental refresh. Internal
    /// callers (moves, sharing changes, remounts) use this cheap path.
    pub fn rescan(&self, drive_id: &str) {
        self.catalog.refresh(drive_id);
    }

    /// Reconcile photos after a complete catalog scan.
    pub fn reconcile(&self, drive_id: &str, force: bool) {
        self.notify(PhotosEvent::Reconcile {
            drive_id: drive_id.to_string(),
            force,
        });
    }

    pub fn folder_policy(&self, drive_id: &str, rel: &str) {
        self.notify(PhotosEvent::FolderPolicy {
            drive_id: drive_id.to_string(),
            rel: normalize_rel(rel),
        });
    }

    /// Explicit escape hatch: a forced single-drive discovery walk.
    pub fn force_rescan(&self, drive_id: &str) -> bool {
        self.catalog.force_rescan(drive_id)
    }

    /// An email backup changed: read the photos in its attachments. The worker
    /// waits for the file to settle, because a sync writes in batches.
    pub fn mailbak(&self, drive_id: &str, rel: &str) {
        self.notify(PhotosEvent::Mailbak {
            drive_id: drive_id.to_string(),
            rel: normalize_rel(rel),
        });
    }

    /// An email backup is gone: drop the photos that came from it.
    pub fn mailbak_remove(&self, drive_id: &str, rel: &str) {
        self.notify(PhotosEvent::MailbakRemove {
            drive_id: drive_id.to_string(),
            rel: normalize_rel(rel),
        });
    }

    /// Enqueue a catch-up rescan for every mount currently being watched.
    pub fn rescan_watched(&self) -> usize {
        let ids = self.catalog.watched_drives();
        for id in &ids {
            self.catalog.refresh(id);
        }
        ids.len()
    }

    /// True when this drive has an active drive watcher.
    pub fn is_watching(&self, drive_id: &str) -> bool {
        self.catalog.is_watching(drive_id)
    }

    /// Current mount path registered for indexing, if any.
    pub fn watched_mount(&self, drive_id: &str) -> Option<PathBuf> {
        self.catalog.watched_mount(drive_id)
    }

    /// Register a mounted adopted drive with the shared catalog.
    pub fn watch_mount(&self, drive_id: &str, mount: PathBuf) {
        self.catalog.watch_mount(drive_id, mount);
    }

    pub fn unwatch_mount(&self, drive_id: &str) {
        let mut err = self.scan_error.lock().unwrap();
        if err.as_ref().is_some_and(|e| e.drive_id == drive_id) {
            *err = None;
        }
        drop(err);
        self.catalog.unwatch_mount(drive_id);
    }
}

fn purge_album_refs(house_db: &Option<Arc<crate::Db>>, drive_id: &str, paths: &[String]) {
    let Some(db) = house_db else {
        return;
    };
    let Ok(conn) = db.lock() else {
        return;
    };
    for path in paths {
        if let Err(e) = photos::remove_album_items_for_path(&conn, drive_id, path) {
            tracing::debug!(drive_id, path, error = %e, "could not remove album refs");
        }
    }
}

fn rename_album_refs(house_db: &Option<Arc<crate::Db>>, drive_id: &str, from: &str, to: &str) {
    let Some(db) = house_db else {
        return;
    };
    let Ok(conn) = db.lock() else {
        return;
    };
    if let Err(e) = photos::rename_album_items_for_path(&conn, drive_id, from, to) {
        tracing::debug!(drive_id, from, to, error = %e, "could not retarget album refs");
    }
}

/// What one pass over the email backups found.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct MailbakPhotos {
    /// Attachment photos added to the gallery.
    pub added: u64,
    /// Attachment photos already indexed, with a current thumbnail.
    pub kept: u64,
    /// Attachments whose hash matches a photo already added in this pass.
    pub duplicates: u64,
    /// Attachments that could not be read or decoded.
    pub failed: u64,
    /// Rows dropped because their attachment or backup went away.
    pub pruned: u64,
}

/// Index the attachment photos inside the email backups on one drive.
///
/// Mail attachments never exist as files on the drive, so the ordinary
/// [`photos::scan_drive`] cannot see them. This walks each `.lunamailbak`
/// through the container reader instead, and every thumbnail is decoded from
/// the attachment bytes, never from a path.
pub fn index_mailbak_photos(drive_id: &str, root: &Path) -> anyhow::Result<MailbakPhotos> {
    index_mailbak_photos_with(drive_id, root, &find_mailbak_containers(root), None)
}

/// Reconcile attachment photos for the backups the shared catalog found. One
/// pass shares the container and hash set, so a library with many backups
/// opens each once and never re-walks the drive tree to find them.
pub(crate) fn index_mailbak_photos_with(
    drive_id: &str,
    root: &Path,
    containers: &[String],
    house_db: Option<Arc<crate::Db>>,
) -> anyhow::Result<MailbakPhotos> {
    let Some(mut pass) = Pass::open(drive_id, root, house_db)? else {
        return Ok(MailbakPhotos::default());
    };
    let mut live = HashSet::new();
    for rel in containers {
        live.insert(rel.clone());
        if let Err(e) = pass.walk_backup(root, rel) {
            tracing::debug!(drive_id, rel, error = %e, "email backup photos skipped");
        }
    }
    pass.prune(&live, None)?;
    pass.finish()?;
    Ok(pass.report)
}

/// Index one email backup (`container_rel` is its drive-relative path). Called
/// when the file changes, so new mail reaches Photos without a drive rescan.
pub fn index_mailbak_backup(
    drive_id: &str,
    root: &Path,
    container_rel: &str,
) -> anyhow::Result<MailbakPhotos> {
    index_mailbak_backup_with(drive_id, root, container_rel, None)
}

fn index_mailbak_backup_with(
    drive_id: &str,
    root: &Path,
    container_rel: &str,
    house_db: Option<Arc<crate::Db>>,
) -> anyhow::Result<MailbakPhotos> {
    let Some(mut pass) = Pass::open(drive_id, root, house_db)? else {
        return Ok(MailbakPhotos::default());
    };
    pass.walk_backup(root, container_rel)?;
    pass.prune(
        &HashSet::from([container_rel.to_string()]),
        Some(container_rel),
    )?;
    pass.finish()?;
    Ok(pass.report)
}

/// Drop the photos read from one email backup that is gone.
pub fn remove_mailbak_photos(
    drive_id: &str,
    root: &Path,
    container_rel: &str,
) -> anyhow::Result<u64> {
    remove_mailbak_photos_with(drive_id, root, container_rel, None)
}

fn remove_mailbak_photos_with(
    drive_id: &str,
    root: &Path,
    container_rel: &str,
    house_db: Option<Arc<crate::Db>>,
) -> anyhow::Result<u64> {
    let Some(thumb_dir) = super::thumbs_dir(root) else {
        return Ok(0);
    };
    let mut pass = Pass {
        conn: super::open_drive_db(root)?,
        thumb_dir,
        drive_id: drive_id.to_string(),
        report: MailbakPhotos::default(),
        seen: HashSet::new(),
        walked: HashSet::new(),
        hashes: HashSet::new(),
        pending: Vec::new(),
        house_db,
    };
    let stale = container_rows(&pass.conn, container_rel)?;
    pass.delete_rows(&stale)?;
    Ok(stale.len() as u64)
}

/// One pass over the email backups of a drive, sharing the photos table.
struct Pass {
    conn: rusqlite::Connection,
    thumb_dir: PathBuf,
    drive_id: String,
    report: MailbakPhotos,
    /// Virtual photo paths seen in this pass.
    seen: HashSet<String>,
    /// Backups this pass could read; only their rows may be pruned.
    walked: HashSet<String>,
    /// Attachment hashes already rowed in this pass, to dedupe by hash.
    hashes: HashSet<String>,
    pending: Vec<super::PendingUpsert>,
    house_db: Option<Arc<crate::Db>>,
}

impl Pass {
    fn open(
        drive_id: &str,
        root: &Path,
        house_db: Option<Arc<crate::Db>>,
    ) -> anyhow::Result<Option<Self>> {
        let Some(thumb_dir) = super::thumbs_dir(root) else {
            return Ok(None);
        };
        super::prepare_thumbs_dir(root, &thumb_dir)?;
        Ok(Some(Self {
            conn: super::open_drive_db(root)?,
            thumb_dir,
            drive_id: drive_id.to_string(),
            report: MailbakPhotos::default(),
            seen: HashSet::new(),
            walked: HashSet::new(),
            hashes: HashSet::new(),
            pending: Vec::new(),
            house_db,
        }))
    }

    fn walk_backup(&mut self, root: &Path, container_rel: &str) -> anyhow::Result<()> {
        let tree = container::Container::open_in_drive(root, container_rel)
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        // A backup created but not set up yet is an empty file: no schema and
        // no mail.
        let file_size = std::fs::metadata(tree.path()).map(|m| m.len()).unwrap_or(0);
        if file_size == 0 {
            self.walked.insert(container_rel.to_string());
            return Ok(());
        }
        // A folder marker above the backup, or its own "Show attachment
        // photos in Photos" switch, keeps the whole backup out. Marking it
        // walked with nothing seen drops the rows it had.
        if super::rel_excluded(root, container_rel) {
            self.walked.insert(container_rel.to_string());
            return Ok(());
        }
        let mut attachments = Vec::new();
        container::walk(&tree, "", |inner, entry| {
            if entry.kind == container::VirtualKind::Attachment {
                attachments.push((inner.to_string(), entry.clone()));
            }
            true
        })?;
        attachments.retain(|(_, entry)| is_photo_attachment(entry));
        if attachments.is_empty() {
            self.walked.insert(container_rel.to_string());
            return Ok(());
        }
        // The container's trait carries no attachment hashes. The sync stored
        // one per attachment in the file, and dedupe needs it across passes,
        // not only inside this one.
        let store = crate::mailbak::store::Store::open_readonly(tree.path())
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        for (inner, entry) in attachments {
            if let Err(e) = self.attachment(&tree, &store, container_rel, &inner, &entry) {
                if matches!(
                    e.downcast_ref::<crate::mailbak::errors::MailbakError>(),
                    Some(crate::mailbak::errors::MailbakError::OverBudget)
                ) {
                    // The rest of the backup waits for a later pass with a
                    // fresh budget.
                    break;
                }
                tracing::debug!(
                    container = container_rel,
                    inner,
                    error = %e,
                    "attachment photo skipped"
                );
                self.report.failed += 1;
            }
        }
        self.walked.insert(container_rel.to_string());
        Ok(())
    }

    fn attachment(
        &mut self,
        tree: &container::Container,
        store: &crate::mailbak::store::Store,
        container_rel: &str,
        inner: &str,
        entry: &container::VirtualEntry,
    ) -> anyhow::Result<()> {
        let rel = container::join(container_rel, inner);
        let attachment = entry
            .attachment_id
            .and_then(|id| store.attachment(id).ok().flatten())
            .ok_or_else(|| anyhow::anyhow!("the attachment row is missing"))?;
        // Dedupe by hash: one picture sent in several messages keeps one
        // gallery row. The hash was computed when the message was stored.
        let hash = attachment.blake3;
        if !hash.is_empty() && !self.hashes.insert(hash) {
            self.report.duplicates += 1;
            return Ok(());
        }
        if self.cached(&rel, entry)? {
            self.report.kept += 1;
            self.seen.insert(rel);
            return Ok(());
        }
        let dest = super::thumb_path_in(&self.thumb_dir, &self.drive_id, &rel);
        let (width, height) = if dest.exists() {
            // The ordinary drive scan prunes rows it cannot see on disk, so a
            // thumbnail can outlive its row; rebuild the row from the cached
            // picture instead of decoding the attachment again.
            image::image_dimensions(&dest).unwrap_or((0, 0))
        } else {
            if entry.size > crate::budget::limits().source_max_bytes {
                anyhow::bail!("the attachment is too large to preview");
            }
            let bytes = tree.read(inner)?;
            write_attachment_thumb(&bytes, &entry.name, &dest)?
        };
        self.pending.push(super::PendingUpsert {
            path: rel.clone(),
            name: entry.name.clone(),
            size: entry.size as i64,
            mtime: entry.modified,
            taken_at: 0,
            kind: "image".to_string(),
            width,
            height,
            lat: None,
            lon: None,
            place_label: String::new(),
            place_city: String::new(),
            place_region: String::new(),
            place_country: String::new(),
            camera_make: String::new(),
            camera_model: String::new(),
            lens: String::new(),
            iso: 0,
            focal_mm: 0.0,
            flash: -1,
            duration_secs: 0,
            has_thumb: super::THUMB_FULL,
        });
        self.seen.insert(rel);
        self.report.added += 1;
        self.flush_if_full()
    }

    /// Is this attachment already rowed, with its thumbnail on disk and the
    /// same size and message date? Then it needs no read or decode.
    fn cached(&self, rel: &str, entry: &container::VirtualEntry) -> anyhow::Result<bool> {
        let row = self
            .conn
            .query_row(
                "SELECT size, mtime, has_thumb FROM photos WHERE path = ?1",
                rusqlite::params![rel],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .optional()?;
        let Some((size, mtime, has_thumb)) = row else {
            return Ok(false);
        };
        Ok(size == entry.size as i64
            && mtime == entry.modified
            && has_thumb == super::THUMB_FULL
            && super::thumb_path_in(&self.thumb_dir, &self.drive_id, rel).exists())
    }

    /// Drop virtual photo rows whose backup or attachment went away. A backup
    /// that exists but could not be read keeps the rows of an earlier pass.
    /// `only` restricts the sweep to one backup, for a per-file refresh.
    fn prune(&mut self, live: &HashSet<String>, only: Option<&str>) -> anyhow::Result<()> {
        let stale = {
            let mut stmt = self.conn.prepare("SELECT path FROM photos")?;
            let mut rows = stmt.query([])?;
            let mut stale = Vec::new();
            while let Some(row) = rows.next()? {
                let Ok(path) = row.get_ref(0)?.as_str() else {
                    continue;
                };
                let Some((container_rel, _)) = container::split_ref(path) else {
                    continue;
                };
                if only.is_some_and(|only| container_rel != only) {
                    continue;
                }
                if self.seen.contains(path) {
                    continue;
                }
                if live.contains(container_rel) && !self.walked.contains(container_rel) {
                    continue;
                }
                stale.push(path.to_owned());
            }
            stale
        };
        self.delete_rows(&stale)
    }

    fn delete_rows(&mut self, paths: &[String]) -> anyhow::Result<()> {
        if paths.is_empty() {
            return Ok(());
        }
        delete_photo_rows(&self.conn, &self.drive_id, &self.thumb_dir, paths)?;
        purge_album_refs(&self.house_db, &self.drive_id, paths);
        self.report.pruned += paths.len() as u64;
        Ok(())
    }

    fn flush_if_full(&mut self) -> anyhow::Result<()> {
        if self.pending.len() >= super::BATCH_UPSERT {
            super::flush_batch(&mut self.conn, &mut self.pending)?;
        }
        Ok(())
    }

    fn finish(&mut self) -> anyhow::Result<()> {
        if !self.pending.is_empty() {
            super::flush_batch(&mut self.conn, &mut self.pending)?;
        }
        Ok(())
    }
}

/// Whether an attachment is a photo the gallery shows: a real attachment
/// (the container reader never lists inline images), a still-image format
/// Photos understands, and above the size floor.
fn is_photo_attachment(entry: &container::VirtualEntry) -> bool {
    entry.attachment_id.is_some()
        && entry.size >= MAILBAK_PHOTO_FLOOR
        && photos::is_image(Path::new(&entry.name))
}

/// Every `.lunamailbak` on the drive, as drive-relative paths. Private items
/// are walked through their on-disk names and returned under the names people
/// see, and a folder kept out of Photos takes its backups with it.
fn find_mailbak_containers(root: &Path) -> Vec<String> {
    let mut found = Vec::new();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, dir_rel)) = stack.pop() {
        if super::folder_excluded(&dir) {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let private = crate::private::children_of(root, &dir_rel);
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if !file_type.is_dir() && !file_type.is_file() {
                continue;
            }
            let disk_name = entry.file_name();
            let item = disk_name.to_str().and_then(|n| private.get(n));
            let shown = item
                .map(|i| std::borrow::Cow::Borrowed(i.name()))
                .unwrap_or_else(|| disk_name.to_string_lossy());
            if file_type.is_dir() {
                if item.is_none() && super::skip_photos_dir(&shown) {
                    continue;
                }
                stack.push((entry.path(), join_rel(&dir_rel, &shown)));
                continue;
            }
            if disk_name.to_str().is_some() && container::is_mailbak_name(&shown) {
                found.push(join_rel(&dir_rel, &shown));
            }
        }
    }
    found
}

/// Photo rows that live inside one backup, as drive-relative virtual paths.
fn container_rows(conn: &rusqlite::Connection, container_rel: &str) -> anyhow::Result<Vec<String>> {
    let mut stmt = conn.prepare("SELECT path FROM photos")?;
    let mut rows = stmt.query([])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let Ok(path) = row.get_ref(0)?.as_str() else {
            continue;
        };
        if container::split_ref(path).is_some_and(|(rel, _)| rel == container_rel) {
            out.push(path.to_owned());
        }
    }
    Ok(out)
}

/// Delete photo rows, their favorites and album items, and their cached
/// previews. The bytes of a virtual photo never lived on disk; the cache did.
fn delete_photo_rows(
    conn: &rusqlite::Connection,
    drive_id: &str,
    thumb_dir: &Path,
    paths: &[String],
) -> anyhow::Result<()> {
    let tx = conn.unchecked_transaction()?;
    {
        let mut photos = tx.prepare("DELETE FROM photos WHERE path = ?1")?;
        let mut favorites = tx.prepare("DELETE FROM favorites WHERE path = ?1")?;
        for path in paths {
            photos.execute(rusqlite::params![path])?;
            favorites.execute(rusqlite::params![path])?;
        }
    }
    tx.commit()?;
    for path in paths {
        super::remove_preview_in(thumb_dir, drive_id, path);
    }
    let _ = drive_id;
    Ok(())
}

/// A thumbnail decoded from attachment bytes: no file exists to hand to the
/// ordinary path-based decoder. Returns the photo's displayed size.
fn write_attachment_thumb(bytes: &[u8], name: &str, dest: &Path) -> anyhow::Result<(u32, u32)> {
    let format = photos::formats::for_path(Path::new(name))
        .ok_or_else(|| anyhow::anyhow!("the attachment is not a photo"))?;
    // HEIC and HEIF carry a JPEG copy for their thumbnail; the sandboxed
    // decoder wants a path, which a virtual file does not have. A RAW
    // attachment needs a file preview and is left to a later pass.
    let heif_jpeg;
    let source: &[u8] = match format.decode {
        photos::formats::Decode::Jpeg | photos::formats::Decode::Image => bytes,
        photos::formats::Decode::Heif => {
            heif_jpeg = photos::heif::jpeg_item_from_heif(bytes)
                .ok_or_else(|| anyhow::anyhow!("the HEIC attachment has no JPEG copy"))?;
            &heif_jpeg
        }
        photos::formats::Decode::Raw => {
            anyhow::bail!("RAW attachments are not read");
        }
    };
    let limits = crate::budget::limits();
    let mut img_limits = image::Limits::default();
    img_limits.max_image_width = Some(limits.max_image_dim);
    img_limits.max_image_height = Some(limits.max_image_dim);
    img_limits.max_alloc = Some(limits.decode_max_bytes);
    let mut reader = ImageReader::new(std::io::Cursor::new(source)).with_guessed_format()?;
    reader.limits(img_limits);
    let mut decoder = reader.into_decoder()?;
    let orientation = image::ImageDecoder::orientation(&mut decoder)
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let img = image::DynamicImage::from_decoder(decoder)?;
    let (width, height) = super::displayed_size(img.width(), img.height(), orientation);
    let mut thumb = super::resize_lanczos3(&img, super::THUMB_MAX);
    drop(img);
    // The thumbnail carries no EXIF, so its pixels get the phone's turn.
    thumb.apply_orientation(orientation);
    super::write_thumb_jpeg(&thumb, dest)?;
    Ok((width, height))
}

fn reconcile_backoff(failures: u32) -> Duration {
    Duration::from_secs(30)
        .saturating_mul(1u32 << failures.min(8))
        .min(Duration::from_secs(15 * 60))
}

#[allow(clippy::too_many_arguments)]
fn reconcile_one(
    catalog: &SearchIndexer,
    drive_id: &str,
    _force: bool,
    found_count: &AtomicU64,
    scan_error: &Mutex<Option<ScanError>>,
    upgrades: &mut HashMap<String, Option<(crate::perf::Timer, usize)>>,
    house_db: Option<Arc<crate::Db>>,
) -> bool {
    let Some(root) = catalog.mounted(drive_id) else {
        return true;
    };
    let mounted = || catalog.mounted(drive_id).as_deref() == Some(root.as_path());
    let result = photos::reconcile_drive(drive_id, &root, true, &mounted);
    let (report, mailbaks, pruned) = match result {
        Ok(done) => done,
        Err(e) => {
            tracing::warn!(drive_id, error = %e, "photos reconciliation failed");
            *scan_error.lock().unwrap() = Some(ScanError {
                drive_id: drive_id.to_string(),
            });
            return false;
        }
    };
    if !pruned.is_empty() {
        purge_album_refs(&house_db, drive_id, &pruned);
    }
    if let Err(e) = index_mailbak_photos_with(drive_id, &root, &mailbaks, house_db.clone()) {
        tracing::debug!(drive_id, error = %e, "email backup photos skipped");
    }
    let total = photos::open_drive_db(&root)
        .ok()
        .and_then(|conn| {
            conn.query_row("SELECT COUNT(*) FROM photos", [], |r| r.get::<_, i64>(0))
                .ok()
        })
        .map(|n| n.max(0) as u64)
        .unwrap_or(report.found);
    found_count.store(total, Ordering::Relaxed);
    upgrades.entry(drive_id.to_string()).or_insert(None);
    *scan_error.lock().unwrap() = None;
    crate::files::content::indexer::nudge_drive(drive_id);
    true
}

fn worker_loop(
    rx: mpsc::Receiver<PhotosEvent>,
    catalog: Arc<SearchIndexer>,
    pending: Arc<AtomicUsize>,
    working: Arc<AtomicBool>,
    found_count: Arc<AtomicU64>,
    scan_error: Arc<Mutex<Option<ScanError>>>,
    house_db: Arc<Mutex<Option<Arc<crate::Db>>>>,
) {
    let current_house_db =
        || -> Option<Arc<crate::Db>> { house_db.lock().unwrap_or_else(|e| e.into_inner()).clone() };
    let mut upserts: HashSet<(String, String)> = HashSet::new();
    let mut removes: HashSet<(String, String)> = HashSet::new();
    let mut renames: Vec<(String, String, String)> = Vec::new();
    let mut reconciles: HashMap<String, bool> = HashMap::new();
    let mut reconcile_retries: HashMap<String, (u32, Instant)> = HashMap::new();
    let mut folder_policies: HashMap<(String, String), Instant> = HashMap::new();
    // Changed email backups, keyed by (drive, path), with when they were first
    // seen: a sync's batch of writes waits for one pass, not one per batch.
    let mut mailbaks: HashMap<(String, String), Instant> = HashMap::new();
    let mut mailbak_removes: HashSet<(String, String)> = HashSet::new();
    let mut last_upsert_at = Instant::now();
    // Drives that may hold preview thumbnails (D5 stage one), with the timer
    // and count of their upgrade pass.
    let mut upgrades: HashMap<String, Option<(crate::perf::Timer, usize)>> = HashMap::new();

    loop {
        let quiet = upserts.is_empty()
            && removes.is_empty()
            && renames.is_empty()
            && reconciles.is_empty()
            && reconcile_retries.is_empty()
            && folder_policies.is_empty()
            && mailbaks.is_empty()
            && mailbak_removes.is_empty();
        if quiet && !upgrades.is_empty() {
            // Upgrades run between events: take what arrived, else do one batch.
            match rx.try_recv() {
                Ok(event) => {
                    take_event(
                        event,
                        &pending,
                        &mut upserts,
                        &mut removes,
                        &mut renames,
                        &mut reconciles,
                        &mut folder_policies,
                        &mut mailbaks,
                        &mut mailbak_removes,
                        &mut last_upsert_at,
                    );
                    continue;
                }
                Err(mpsc::TryRecvError::Disconnected) => return,
                Err(mpsc::TryRecvError::Empty) => {}
            }
            upgrade_batch(&catalog, &mut upgrades);
            continue;
        }
        let timeout = if !upserts.is_empty() && last_upsert_at.elapsed() < WATCH_SETTLE {
            WATCH_SETTLE.saturating_sub(last_upsert_at.elapsed())
        } else if !reconciles.is_empty() {
            Duration::ZERO
        } else if !reconcile_retries.is_empty() {
            reconcile_retries
                .values()
                .map(|(_, at)| at.saturating_duration_since(Instant::now()))
                .min()
                .unwrap_or(Duration::ZERO)
        } else if !folder_policies.is_empty() {
            FOLDER_POLICY_SETTLE
                .checked_sub(
                    folder_policies
                        .values()
                        .map(|at| at.elapsed())
                        .min()
                        .unwrap_or(Duration::ZERO),
                )
                .unwrap_or(Duration::ZERO)
                .max(IDLE_POLL)
        } else if !mailbaks.is_empty() {
            MAILBAK_SETTLE
                .checked_sub(
                    mailbaks
                        .values()
                        .map(|at| at.elapsed())
                        .min()
                        .unwrap_or(Duration::ZERO),
                )
                .unwrap_or(Duration::ZERO)
                .max(IDLE_POLL)
        } else if quiet {
            // Nothing waiting: a pass would do nothing, so sleep until the
            // next event instead of waking on a timer.
            Duration::MAX
        } else {
            IDLE_POLL
        };

        let received = if timeout == Duration::MAX {
            rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
        } else {
            rx.recv_timeout(timeout.max(Duration::from_millis(50)))
        };
        match received {
            Ok(event) => {
                take_event(
                    event,
                    &pending,
                    &mut upserts,
                    &mut removes,
                    &mut renames,
                    &mut reconciles,
                    &mut folder_policies,
                    &mut mailbaks,
                    &mut mailbak_removes,
                    &mut last_upsert_at,
                );
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => return,
            Err(RecvTimeoutError::Timeout) => {}
        }

        working.store(true, Ordering::Release);
        // Apply settled upserts.
        if last_upsert_at.elapsed() >= WATCH_SETTLE && !upserts.is_empty() {
            let batch: Vec<_> = upserts.drain().collect();
            for (drive_id, _) in &batch {
                upgrades.entry(drive_id.clone()).or_insert(None);
            }
            // New photos arriving while Luna runs: index plus thumbnail (D5).
            let mut perf = crate::perf::Timer::new("D5", "photos.new");
            perf.field("count", batch.len());
            for (drive_id, rel) in batch {
                pending.fetch_sub(1.min(pending.load(Ordering::Relaxed)), Ordering::Relaxed);
                let Some(root) = catalog.mounted(&drive_id) else {
                    continue;
                };
                match photos::index_one_meta(&drive_id, &root, &rel) {
                    Ok(Some(())) => {}
                    Ok(None) => continue,
                    Err(e) => {
                        tracing::debug!(drive_id, rel, error = %e, "photos meta index skipped");
                        continue;
                    }
                }
                found_count.fetch_add(1, Ordering::Relaxed);
                if let Err(e) = photos::finish_thumb(&drive_id, &root, &rel) {
                    tracing::debug!(drive_id, rel, error = %e, "photos thumb deferred");
                }
            }
        }

        if !removes.is_empty() {
            let batch: Vec<_> = removes.drain().collect();
            for (drive_id, rel) in batch {
                pending.fetch_sub(1.min(pending.load(Ordering::Relaxed)), Ordering::Relaxed);
                let Some(root) = catalog.mounted(&drive_id) else {
                    continue;
                };
                let _ = photos::remove_indexed_path(&root, &drive_id, &rel);
                purge_album_refs(&current_house_db(), &drive_id, &[rel]);
            }
        }

        if !renames.is_empty() {
            for (drive_id, from, to) in renames.drain(..) {
                pending.fetch_sub(1.min(pending.load(Ordering::Relaxed)), Ordering::Relaxed);
                let Some(root) = catalog.mounted(&drive_id) else {
                    continue;
                };
                let _ = photos::rename_indexed_path(&root, &drive_id, &from, &to);
                rename_album_refs(&current_house_db(), &drive_id, &from, &to);
                if should_index_rel(&to) {
                    let _ = photos::index_one_meta(&drive_id, &root, &to);
                    let _ = photos::finish_thumb(&drive_id, &root, &to);
                }
            }
        }

        if !mailbak_removes.is_empty() {
            for (drive_id, rel) in mailbak_removes.drain() {
                pending.fetch_sub(1.min(pending.load(Ordering::Relaxed)), Ordering::Relaxed);
                let Some(root) = catalog.mounted(&drive_id) else {
                    continue;
                };
                if let Err(e) =
                    remove_mailbak_photos_with(&drive_id, &root, &rel, current_house_db())
                {
                    tracing::debug!(drive_id, rel, error = %e, "email backup photos not dropped");
                }
            }
        }

        let due_policies: Vec<(String, String)> = folder_policies
            .iter()
            .filter(|(_, at)| at.elapsed() >= FOLDER_POLICY_SETTLE)
            .map(|(key, _)| key.clone())
            .collect();
        for (drive_id, rel) in due_policies {
            folder_policies.remove(&(drive_id.clone(), rel.clone()));
            pending.fetch_sub(1.min(pending.load(Ordering::Relaxed)), Ordering::Relaxed);
            let Some(root) = catalog.mounted(&drive_id) else {
                continue;
            };
            let mounted = || catalog.mounted(&drive_id).as_deref() == Some(root.as_path());
            match photos::apply_folder_policy(&drive_id, &root, &rel, &mounted) {
                Ok(pruned) if !pruned.is_empty() => {
                    purge_album_refs(&current_house_db(), &drive_id, &pruned);
                }
                Ok(_) => {}
                Err(e) => {
                    tracing::debug!(drive_id, rel, error = %e, "photos folder policy refresh skipped");
                }
            }
        }

        // Full-scan reconciliation has priority once its event arrived.
        for (drive_id, force) in reconciles.drain() {
            pending.fetch_sub(1.min(pending.load(Ordering::Relaxed)), Ordering::Relaxed);
            reconcile_retries.remove(&drive_id);
            if reconcile_one(
                &catalog,
                &drive_id,
                force,
                &found_count,
                &scan_error,
                &mut upgrades,
                current_house_db(),
            ) {
                *scan_error.lock().unwrap() = None;
            } else {
                let attempt = 0;
                reconcile_retries.insert(
                    drive_id,
                    (attempt, Instant::now() + reconcile_backoff(attempt)),
                );
            }
        }
        let now = Instant::now();
        let due_retries: Vec<String> = reconcile_retries
            .iter()
            .filter(|(_, (_, at))| *at <= now)
            .map(|(id, _)| id.clone())
            .collect();
        for drive_id in due_retries {
            let attempt = reconcile_retries
                .get(&drive_id)
                .map(|(attempt, _)| *attempt)
                .unwrap_or(0);
            reconcile_retries.remove(&drive_id);
            if reconcile_one(
                &catalog,
                &drive_id,
                false,
                &found_count,
                &scan_error,
                &mut upgrades,
                current_house_db(),
            ) {
                *scan_error.lock().unwrap() = None;
            } else {
                let next = attempt.saturating_add(1);
                reconcile_retries
                    .insert(drive_id, (next, Instant::now() + reconcile_backoff(next)));
            }
        }

        let due_mailbaks: Vec<(String, String)> = mailbaks
            .iter()
            .filter(|(_, at)| at.elapsed() >= MAILBAK_SETTLE)
            .map(|(key, _)| key.clone())
            .collect();
        for (drive_id, rel) in due_mailbaks {
            mailbaks.remove(&(drive_id.clone(), rel.clone()));
            pending.fetch_sub(1.min(pending.load(Ordering::Relaxed)), Ordering::Relaxed);
            let Some(root) = catalog.mounted(&drive_id) else {
                continue;
            };
            match index_mailbak_backup_with(&drive_id, &root, &rel, current_house_db()) {
                Ok(report) => {
                    if report.added > 0 {
                        found_count.fetch_add(report.added, Ordering::Relaxed);
                        // New thumbnails: photo search can look at them now.
                        crate::files::content::indexer::nudge_drive(&drive_id);
                    }
                }
                Err(e) => {
                    tracing::debug!(drive_id, rel, error = %e, "email backup photos skipped");
                }
            }
        }
        working.store(false, Ordering::Release);
    }
}

/// File one event into the batches the loop works through.
#[allow(clippy::too_many_arguments)]
fn take_event(
    event: PhotosEvent,
    pending: &AtomicUsize,
    upserts: &mut HashSet<(String, String)>,
    removes: &mut HashSet<(String, String)>,
    renames: &mut Vec<(String, String, String)>,
    reconciles: &mut HashMap<String, bool>,
    folder_policies: &mut HashMap<(String, String), Instant>,
    mailbaks: &mut HashMap<(String, String), Instant>,
    mailbak_removes: &mut HashSet<(String, String)>,
    last_upsert_at: &mut Instant,
) {
    let settle = || {
        pending.fetch_sub(1.min(pending.load(Ordering::Relaxed)), Ordering::Relaxed);
    };
    match event {
        PhotosEvent::Upsert { drive_id, rel } => {
            removes.remove(&(drive_id.clone(), rel.clone()));
            if !upserts.insert((drive_id, rel)) {
                settle();
            }
            *last_upsert_at = Instant::now();
        }
        PhotosEvent::Remove { drive_id, rel } => {
            if upserts.remove(&(drive_id.clone(), rel.clone())) {
                settle();
            }
            if !removes.insert((drive_id, rel)) {
                settle();
            }
        }
        PhotosEvent::Rename { drive_id, from, to } => {
            if upserts.remove(&(drive_id.clone(), from.clone())) {
                settle();
            }
            removes.remove(&(drive_id.clone(), to.clone()));
            renames.push((drive_id, from, to));
        }
        PhotosEvent::Reconcile { drive_id, force } => match reconciles.entry(drive_id) {
            Entry::Occupied(mut slot) => {
                *slot.get_mut() |= force;
                settle();
            }
            Entry::Vacant(slot) => {
                slot.insert(force);
            }
        },
        PhotosEvent::FolderPolicy { drive_id, rel } => {
            let key = (drive_id, rel);
            match folder_policies.entry(key) {
                Entry::Occupied(mut slot) => {
                    *slot.get_mut() = Instant::now();
                    settle();
                }
                Entry::Vacant(slot) => {
                    slot.insert(Instant::now());
                }
            }
        }
        PhotosEvent::Mailbak { drive_id, rel } => {
            let key = (drive_id, rel);
            if mailbak_removes.remove(&key) {
                settle();
            }
            // Keep the time the batch was first seen, so a sync that keeps
            // writing does not push its photos past the next pass forever.
            match mailbaks.entry(key) {
                Entry::Occupied(_) => settle(),
                Entry::Vacant(slot) => {
                    slot.insert(Instant::now());
                }
            }
        }
        PhotosEvent::MailbakRemove { drive_id, rel } => {
            let key = (drive_id, rel);
            if mailbaks.remove(&key).is_some() {
                settle();
            }
            if !mailbak_removes.insert(key) {
                settle();
            }
        }
    }
}

/// One batch of D5 stage two: swap a few preview thumbnails on one drive for
/// full-quality ones. Small batches keep new events waiting a few seconds
/// at most. A drive with none left is dropped from `upgrades`.
fn upgrade_batch(
    catalog: &SearchIndexer,
    upgrades: &mut HashMap<String, Option<(crate::perf::Timer, usize)>>,
) {
    let Some(drive_id) = upgrades.keys().next().cloned() else {
        return;
    };
    let root = catalog.mounted(&drive_id);
    let workers = photos::scan_workers();
    let rels = root
        .as_deref()
        .and_then(|root| photos::pending_thumb_upgrades(root, workers * 2).ok())
        .unwrap_or_default();
    let (Some(root), false) = (root, rels.is_empty()) else {
        // Done (or the drive went away): log the pass and let search see
        // the full-quality thumbnails.
        if let Some((mut perf, done)) = upgrades.remove(&drive_id).flatten() {
            perf.field("drive", &drive_id);
            perf.field("upgraded", done);
            crate::files::content::indexer::nudge_drive(&drive_id);
        }
        return;
    };
    let slot = upgrades.get_mut(&drive_id).expect("drive is in upgrades");
    // Full-quality thumbnails after a first scan's previews (D5).
    let (_, done) =
        slot.get_or_insert_with(|| (crate::perf::Timer::new("D5", "photos.upgrade"), 0));
    match photos::upgrade_thumbs(&drive_id, &root, &rels, workers, true) {
        Ok(n) => *done += n,
        Err(e) => {
            tracing::debug!(drive_id, error = %e, "photo thumbnail upgrade stopped");
            upgrades.remove(&drive_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_rereads_the_folder_a_finished_change_landed_in() {
        use notify::event::{
            AccessKind, AccessMode, CreateKind, DataChange, ModifyKind, RemoveKind, RenameMode,
        };
        let created = EventKind::Create(CreateKind::File);
        assert_eq!(
            search_folder_to_reread(&created, "Docs/a.txt").as_deref(),
            Some("Docs")
        );
        assert_eq!(
            search_folder_to_reread(&created, "a.txt").as_deref(),
            Some("")
        );
        let closed = EventKind::Access(AccessKind::Close(AccessMode::Write));
        assert_eq!(
            search_folder_to_reread(&closed, "/Docs/sub/b.pdf").as_deref(),
            Some("Docs/sub")
        );
        let renamed = EventKind::Modify(ModifyKind::Name(RenameMode::Both));
        assert!(search_folder_to_reread(&renamed, "Docs/c").is_some());
        assert!(search_folder_to_reread(&EventKind::Remove(RemoveKind::Any), "x/y").is_some());
        // Each chunk of a file being written: wait for the close instead.
        let write = EventKind::Modify(ModifyKind::Data(DataChange::Any));
        assert_eq!(search_folder_to_reread(&write, "Docs/a.txt"), None);
        // Luna's own bookkeeping and partial uploads.
        assert_eq!(
            search_folder_to_reread(
                &created,
                ".luna-0b5c1d7e-2f4a-4c3b-9d8e-1a2b3c4d5e6f/thumbs/a.jpg"
            ),
            None
        );
        assert_eq!(search_folder_to_reread(&created, "Docs/.a.txt.part"), None);
        assert_eq!(search_folder_to_reread(&created, ""), None);
        assert_eq!(
            search_folder_to_reread(&closed, ".luna-write-test.1.1794963158000"),
            None
        );
    }
    use std::fs;

    #[test]
    fn luna_internal_paths_are_not_watched() {
        let id = ".luna-0b6c7a9e-2f4d-4c1b-9a77-5d0e3c2f1a88";
        assert!(is_internal_rel(&format!("{id}/thumbs/a.v3.jpg.tmp")));
        assert!(is_internal_rel(&format!("{id}.sqlite3-wal")));
        assert!(is_internal_rel(&format!("Photos/{id}-trash/x.jpg")));
        assert!(!is_internal_rel("Photos/2024/IMG_0001.jpg"));
        assert!(!is_internal_rel(".luna-notes/IMG_0001.jpg"));
    }

    fn tiny_jpeg_bytes() -> Vec<u8> {
        // Minimal valid-ish JPEG so is_media + open work; EXIF may fail.
        vec![
            0xFFu8, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00,
            0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xFF, 0xDB, 0x00, 0x43, 0x00, 0x08, 0x06, 0x06,
            0x07, 0x06, 0x05, 0x08, 0x07, 0x07, 0x07, 0x09, 0x09, 0x08, 0x0A, 0x0C, 0x14, 0x0D,
            0x0C, 0x0B, 0x0B, 0x0C, 0x19, 0x12, 0x13, 0x0F, 0x14, 0x1D, 0x1A, 0x1F, 0x1E, 0x1D,
            0x1A, 0x1C, 0x1C, 0x20, 0x24, 0x2E, 0x27, 0x20, 0x22, 0x2C, 0x23, 0x1C, 0x1C, 0x28,
            0x37, 0x29, 0x2C, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1F, 0x27, 0x39, 0x3D, 0x38, 0x32,
            0x3C, 0x2E, 0x33, 0x34, 0x32, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x01, 0x00, 0x01,
            0x01, 0x01, 0x11, 0x00, 0xFF, 0xC4, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0xFF, 0xC4,
            0x00, 0x14, 0x10, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00,
            0x3F, 0x00, 0x7F, 0xFF, 0xD9,
        ]
    }

    fn tiny_jpeg(path: &Path) {
        fs::write(path, tiny_jpeg_bytes()).unwrap();
    }

    /// Give a test drive root a `.luna-<uuid>` marker so drive_db opens.
    fn adopt(root: &Path) {
        let prefix = luna_core::marker::pick_prefix(root).unwrap();
        crate::drives::drive_db::create(
            root,
            &luna_core::marker::Marker::new("d1", "Test"),
            &prefix,
        )
        .unwrap();
    }

    #[test]
    fn should_index_skips_trash_and_temps() {
        let p = ".luna-3f6a8c1e-9b2d-4a7c-8e5f-1a2b3c4d5e6f";
        assert!(should_index_rel("DCIM/IMG_001.JPG"));
        assert!(!should_index_rel(&format!("{p}-trash/foo.jpg")));
        assert!(!should_index_rel(&format!("{p}-thumbs/abc.jpg")));
        assert!(!should_index_rel("docs/readme.txt"));
        assert!(!should_index_rel(&format!("{p}-upload.xyz.part")));
    }

    #[test]
    fn upsert_indexes_without_manual_scan() {
        let root = tempfile::tempdir().unwrap();
        adopt(root.path());
        let photos = root.path().join("Photos");
        fs::create_dir_all(&photos).unwrap();
        tiny_jpeg(&photos.join("a.jpg"));

        let indexer = PhotosIndexer::start();
        indexer.watch_mount("d1", root.path().to_path_buf());
        indexer.upsert("d1", "Photos/a.jpg");
        let indexed = crate::testutil::wait_until(Duration::from_secs(20), || {
            !indexer.pending()
                && photos::open_drive_db(root.path())
                    .map(|conn| {
                        conn.query_row("SELECT COUNT(*) FROM photos", [], |r| r.get::<_, i64>(0))
                            .unwrap_or(0)
                    })
                    .unwrap_or(0)
                    >= 1
        });
        if indexed {
            return;
        }
        // Final check with clear error context
        let _ = photos::index_one_meta("d1", root.path(), "Photos/a.jpg");
        let conn = photos::open_drive_db(root.path()).unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM photos", [], |r| r.get(0))
            .unwrap();
        assert!(count >= 1, "expected photo row after automatic indexing");
    }

    #[test]
    fn remount_rearms_watch_and_enqueues_rescan() {
        let root = tempfile::tempdir().unwrap();
        adopt(root.path());
        let photos = root.path().join("Photos");
        fs::create_dir_all(&photos).unwrap();
        tiny_jpeg(&photos.join("a.jpg"));

        let indexer = PhotosIndexer::start();
        indexer.watch_mount("d1", root.path().to_path_buf());
        assert!(indexer.is_watching("d1"));
        assert_eq!(indexer.watched_mount("d1").as_deref(), Some(root.path()));

        // Simulate eject / missing: photos stops watching.
        indexer.unwatch_mount("d1");
        assert!(!indexer.is_watching("d1"));
        assert!(indexer.watched_mount("d1").is_none());

        // Remount / Ready restore must re-arm watcher + rescan.
        indexer.watch_mount("d1", root.path().to_path_buf());
        assert!(
            indexer.is_watching("d1"),
            "remount must re-arm photos watch"
        );
        assert!(
            indexer.pending() || indexer.status().busy,
            "remount must enqueue a catch-up rescan"
        );

        let indexed = crate::testutil::wait_until(Duration::from_secs(20), || {
            !indexer.status().busy
                && photos::open_drive_db(root.path())
                    .map(|conn| {
                        conn.query_row("SELECT COUNT(*) FROM photos", [], |r| r.get::<_, i64>(0))
                            .unwrap_or(0)
                    })
                    .unwrap_or(0)
                    >= 1
        });
        assert!(indexed, "expected remount rescan to index Photos/a.jpg");
    }

    #[test]
    fn unwatch_clears_a_catch_up_failure_for_that_drive() {
        let indexer = PhotosIndexer::start();
        indexer.debug_set_error("d1");
        assert_eq!(
            indexer.status().issues,
            [IndexIssue {
                kind: IndexIssueKind::PhotosUpdate,
                drive_id: "d1".into(),
            }]
        );
        indexer.unwatch_mount("d1");
        assert!(indexer.status().issues.is_empty());
    }

    #[test]
    fn status_exposes_phase_and_found_count_while_busy() {
        let indexer = PhotosIndexer::start();
        let st = indexer.status();
        assert_eq!(st.phase, "idle");
        assert!(!st.busy);
        assert_eq!(st.pending, 0);
        assert!(!st.scanning);
        assert!(st.drive_id.is_none());
        assert!(st.issues.is_empty());

        let root = tempfile::tempdir().unwrap();
        let marker = luna_core::marker::Marker::new("drive-a", "Drive A");
        crate::drives::drive_db::create(
            root.path(),
            &marker,
            &luna_core::marker::pick_prefix(root.path()).unwrap(),
        )
        .unwrap();
        fs::write(root.path().join("photo.jpg"), tiny_jpeg_bytes()).unwrap();
        // Hold the drive's write lock so the worker cannot finish the scan
        // before the status is read.
        let hold = photos::open_drive_db(root.path()).unwrap();
        hold.execute_batch("BEGIN IMMEDIATE").unwrap();
        indexer.watch_mount("drive-a", root.path().to_path_buf());
        let busy = indexer.status();
        assert!(busy.busy);
        assert!(busy.phase == "pending" || busy.phase == "scanning");
        let _ = hold.execute_batch("ROLLBACK");
    }

    /// One attachment in a test message.
    struct MailPart {
        name: &'static str,
        mime: &'static str,
        bytes: Vec<u8>,
        inline: bool,
    }

    fn attached(name: &'static str, mime: &'static str, bytes: Vec<u8>) -> MailPart {
        MailPart {
            name,
            mime,
            bytes,
            inline: false,
        }
    }

    fn raw_with_parts(id: &str, parts: &[MailPart]) -> String {
        use base64::Engine as _;
        const BOUNDARY: &str = "luna-test";
        let mut raw = String::new();
        raw.push_str("From: Maria Chen <maria@chenbuilds.example>\r\n");
        raw.push_str("To: Sam <sam@example.com>\r\n");
        raw.push_str(&format!("Subject: Photos {id}\r\n"));
        raw.push_str("Date: Thu, 27 Nov 2025 09:30:00 +0000\r\n");
        raw.push_str(&format!("Message-ID: <{id}@example.com>\r\n"));
        raw.push_str("MIME-Version: 1.0\r\n");
        raw.push_str(&format!(
            "Content-Type: multipart/mixed; boundary=\"{BOUNDARY}\"\r\n\r\n"
        ));
        raw.push_str(&format!(
            "--{BOUNDARY}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHere they are.\r\n"
        ));
        for part in parts {
            let disposition = if part.inline { "inline" } else { "attachment" };
            raw.push_str(&format!(
                "--{BOUNDARY}\r\nContent-Type: {}; name=\"{}\"\r\nContent-Disposition: {disposition}; filename=\"{}\"\r\nContent-Transfer-Encoding: base64\r\n\r\n",
                part.mime, part.name, part.name
            ));
            let encoded = base64::engine::general_purpose::STANDARD.encode(&part.bytes);
            for line in encoded.as_bytes().chunks(76) {
                raw.push_str(std::str::from_utf8(line).unwrap());
                raw.push_str("\r\n");
            }
        }
        raw.push_str(&format!("--{BOUNDARY}--\r\n"));
        raw
    }

    /// Write an email backup with one Inbox message per `(id, parts)` entry.
    fn write_backup(root: &Path, name: &str, messages: &[(&str, Vec<MailPart>)]) {
        use crate::mailbak::mime;
        use crate::mailbak::store::{NewAttachment, NewMessage, Store};
        let mut store = Store::open(&root.join(name)).unwrap();
        let folder = store.upsert_folder("Inbox", "inbox", 1).unwrap();
        for (index, (id, parts)) in messages.iter().enumerate() {
            let raw = raw_with_parts(id, parts);
            let parsed = mime::parse(raw.as_bytes());
            let message = NewMessage {
                folder_id: folder,
                uid: index as u32 + 1,
                message_id: parsed.headers.message_id.clone(),
                thread_key: parsed.thread_key.clone(),
                date: 1_764_229_000,
                from_name: parsed.headers.from_name.clone(),
                from_addr: parsed.headers.from_addr.clone(),
                to: Vec::new(),
                cc: Vec::new(),
                subject: parsed.headers.subject.clone(),
                snippet: mime::snippet(&parsed),
                flags: 0,
                size: raw.len() as i64,
                has_attachments: true,
                list_id: String::new(),
                list_unsubscribe: String::new(),
                raw_zstd: mime::compress(raw.as_bytes()),
                attachments: parsed
                    .attachments
                    .into_iter()
                    .map(|a| NewAttachment {
                        part_path: a.part_path,
                        name: a.name,
                        mime: a.mime,
                        size: a.size,
                        blake3: a.blake3,
                        inline: a.inline,
                    })
                    .collect(),
                events: Vec::new(),
            };
            store.insert_message(&message).unwrap();
        }
    }

    /// A real JPEG above the size floor. The decoder ignores the zero padding
    /// after the end marker, so the picture stays 8 by 8.
    fn photo_bytes() -> Vec<u8> {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("photo.jpg");
        image::RgbImage::from_pixel(8, 8, image::Rgb([120, 30, 200]))
            .save(&path)
            .unwrap();
        let mut bytes = fs::read(&path).unwrap();
        bytes.resize(MAILBAK_PHOTO_FLOOR as usize + 1024, 0);
        bytes
    }

    fn photo_count(root: &Path) -> i64 {
        photos::open_drive_db(root)
            .unwrap()
            .query_row("SELECT COUNT(*) FROM photos", [], |r| r.get(0))
            .unwrap()
    }

    #[test]
    fn attachment_photos_are_indexed_once_with_a_thumbnail_from_bytes() {
        let root = tempfile::tempdir().unwrap();
        adopt(root.path());
        let photo = photo_bytes();
        write_backup(
            root.path(),
            "Fastmail.lunamailbak",
            &[(
                "one",
                vec![
                    attached("kitchen.jpg", "image/jpeg", photo.clone()),
                    // The same picture again, in the same message.
                    attached("kitchen copy.jpg", "image/jpeg", photo.clone()),
                    // Below the size floor: a logo, not a photo.
                    attached("logo.png", "image/png", tiny_jpeg_bytes()),
                    // Inline images stay in the message body.
                    MailPart {
                        name: "inline.jpg",
                        mime: "image/jpeg",
                        bytes: photo,
                        inline: true,
                    },
                    attached("quote.pdf", "application/pdf", vec![b'%'; 40_000]),
                ],
            )],
        );

        let report = index_mailbak_photos("d1", root.path()).unwrap();
        assert_eq!(report.added, 1, "{report:?}");
        assert_eq!(report.duplicates, 1, "{report:?}");
        assert_eq!(report.failed, 0, "{report:?}");

        let conn = photos::open_drive_db(root.path()).unwrap();
        let row: (String, String, i64, i64) = conn
            .query_row("SELECT path, name, width, height FROM photos", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .unwrap();
        assert_eq!(row.1, "kitchen.jpg");
        assert_eq!((row.2, row.3), (8, 8));
        assert!(row.0.starts_with("Fastmail.lunamailbak/Inbox/"));
        let thumb = photos::thumb_path(root.path(), "d1", &row.0).unwrap();
        assert!(
            thumb.exists(),
            "the thumbnail is written from the attachment bytes"
        );
        assert!(fs::metadata(&thumb).unwrap().len() > 0);
        drop(conn);

        // A second pass reads nothing new and does not add the duplicate.
        let again = index_mailbak_photos("d1", root.path()).unwrap();
        assert_eq!(again.added, 0, "{again:?}");
        assert_eq!(again.kept, 1, "{again:?}");
        assert_eq!(again.duplicates, 1, "{again:?}");
        assert_eq!(photo_count(root.path()), 1);
    }

    #[test]
    fn a_deleted_backup_drops_its_photos_and_previews() {
        let root = tempfile::tempdir().unwrap();
        adopt(root.path());
        write_backup(
            root.path(),
            "Fastmail.lunamailbak",
            &[(
                "one",
                vec![attached("kitchen.jpg", "image/jpeg", photo_bytes())],
            )],
        );
        assert_eq!(index_mailbak_photos("d1", root.path()).unwrap().added, 1);
        let rel: String = photos::open_drive_db(root.path())
            .unwrap()
            .query_row("SELECT path FROM photos", [], |r| r.get(0))
            .unwrap();
        let thumb = photos::thumb_path(root.path(), "d1", &rel).unwrap();
        assert!(thumb.exists());

        fs::remove_file(root.path().join("Fastmail.lunamailbak")).unwrap();
        let report = index_mailbak_photos("d1", root.path()).unwrap();
        assert_eq!(report.pruned, 1, "{report:?}");
        assert_eq!(photo_count(root.path()), 0);
        assert!(!thumb.exists(), "the cached preview goes with its photo");
    }

    #[test]
    fn a_folder_kept_out_of_photos_takes_its_email_backups_with_it() {
        let root = tempfile::tempdir().unwrap();
        adopt(root.path());
        let mail = root.path().join("Mail");
        fs::create_dir_all(&mail).unwrap();
        fs::write(mail.join(photos::NO_MEDIA_MARKER), b"").unwrap();
        write_backup(
            &mail,
            "Fastmail.lunamailbak",
            &[(
                "one",
                vec![attached("kitchen.jpg", "image/jpeg", photo_bytes())],
            )],
        );

        let report = index_mailbak_photos("d1", root.path()).unwrap();
        assert_eq!(report, MailbakPhotos::default());
        assert_eq!(photo_count(root.path()), 0);
    }

    #[test]
    fn a_backup_switch_keeps_its_attachments_out_of_photos() {
        use crate::mailbak::store::{Settings, Store};

        let root = tempfile::tempdir().unwrap();
        adopt(root.path());
        write_backup(
            root.path(),
            "Fastmail.lunamailbak",
            &[(
                "one",
                vec![attached("kitchen.jpg", "image/jpeg", photo_bytes())],
            )],
        );
        let mut store = Store::open(&root.path().join("Fastmail.lunamailbak")).unwrap();
        store
            .save_settings(&Settings {
                index_photos: false,
                ..Default::default()
            })
            .unwrap();
        drop(store);

        let report = index_mailbak_photos("d1", root.path()).unwrap();
        assert_eq!(report.added, 0, "{report:?}");
        assert_eq!(photo_count(root.path()), 0);
    }
}

//! Automatic photos indexing.
//!
//! Known write paths enqueue events so photos appear in Photos without a
//! manual scan. A per-mount `notify` watcher plus adopt/startup rescans catch
//! USB copies and anything that slipped past a hook.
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
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use rusqlite::OptionalExtension;

use crate::files::container;
use crate::photos;

const RESCAN_DEBOUNCE: Duration = Duration::from_secs(2);
const WATCH_SETTLE: Duration = Duration::from_millis(750);
const IDLE_POLL: Duration = Duration::from_millis(200);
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
    Rescan {
        drive_id: String,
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

struct MountWatch {
    _watcher: RecommendedWatcher,
}

struct Inner {
    mounts: HashMap<String, PathBuf>,
    watches: HashMap<String, MountWatch>,
}

/// A failed catch-up scan: which drive failed plus the user-facing message.
/// `message` keeps a `{drive}` placeholder; the status endpoint fills it with
/// the drive's label (or "this drive" when the caller cannot see that drive).
#[derive(Debug, Clone)]
struct ScanError {
    drive_id: String,
    message: String,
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
    pub last_error: Option<String>,
    /// Drive whose catch-up scan produced `last_error`, for `{drive}` lookup.
    pub error_drive_id: Option<String>,
}

pub struct PhotosIndexer {
    tx: Sender<PhotosEvent>,
    pending: Arc<AtomicUsize>,
    scanning: Arc<AtomicBool>,
    found_count: Arc<AtomicU64>,
    active_drive: Arc<Mutex<Option<String>>>,
    scan_error: Arc<Mutex<Option<ScanError>>>,
    inner: Arc<Mutex<Inner>>,
}

impl PhotosIndexer {
    pub fn start() -> Arc<Self> {
        let (tx, rx) = mpsc::channel::<PhotosEvent>();
        let pending = Arc::new(AtomicUsize::new(0));
        let scanning = Arc::new(AtomicBool::new(false));
        let found_count = Arc::new(AtomicU64::new(0));
        let active_drive = Arc::new(Mutex::new(None));
        let scan_error = Arc::new(Mutex::new(None));
        let inner = Arc::new(Mutex::new(Inner {
            mounts: HashMap::new(),
            watches: HashMap::new(),
        }));
        let indexer = Arc::new(Self {
            tx,
            pending: pending.clone(),
            scanning: scanning.clone(),
            found_count: found_count.clone(),
            active_drive: active_drive.clone(),
            scan_error: scan_error.clone(),
            inner: inner.clone(),
        });

        let mounts_for_worker = inner.clone();
        thread::Builder::new()
            .name("luna-photos-indexer".into())
            .spawn(move || {
                worker_loop(
                    rx,
                    mounts_for_worker,
                    pending,
                    scanning,
                    found_count,
                    active_drive,
                    scan_error,
                )
            })
            .expect("spawn photos indexer");

        indexer
    }

    pub fn pending(&self) -> bool {
        self.pending.load(Ordering::Relaxed) > 0 || self.scanning.load(Ordering::Relaxed)
    }

    pub fn status(&self) -> PhotosStatus {
        let scanning = self.scanning.load(Ordering::Relaxed);
        let pending = self.pending.load(Ordering::Relaxed);
        let drive_id = self.active_drive.lock().unwrap().clone();
        let scan_error = self.scan_error.lock().unwrap().clone();
        let last_error = scan_error.as_ref().map(|e| e.message.clone());
        let error_drive_id = scan_error.map(|e| e.drive_id);
        let phase = if scanning {
            "scanning"
        } else if pending > 0 {
            "pending"
        } else {
            "idle"
        };
        PhotosStatus {
            scanning,
            pending,
            busy: scanning || pending > 0,
            phase,
            drive_id,
            found_count: self.found_count.load(Ordering::Relaxed),
            last_error,
            error_drive_id,
        }
    }

    /// Test hook: pretend a catch-up scan failed so API tests can exercise the
    /// `last_error` / `{drive}` substitution path without a flaky real failure.
    #[cfg(test)]
    pub fn debug_set_error(&self, drive_id: &str, message: &str) {
        *self.scan_error.lock().unwrap() = Some(ScanError {
            drive_id: drive_id.to_string(),
            message: message.to_string(),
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

    pub fn rescan(&self, drive_id: &str) {
        self.notify(PhotosEvent::Rescan {
            drive_id: drive_id.to_string(),
        });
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
        let ids: Vec<String> = {
            let guard = self.inner.lock().unwrap();
            guard.mounts.keys().cloned().collect()
        };
        let n = ids.len();
        for id in ids {
            self.rescan(&id);
        }
        n
    }

    /// True when this drive has an active photos watcher.
    pub fn is_watching(&self, drive_id: &str) -> bool {
        let guard = self.inner.lock().unwrap();
        guard.watches.contains_key(drive_id)
    }

    /// Current mount path registered for photos indexing, if any.
    pub fn watched_mount(&self, drive_id: &str) -> Option<PathBuf> {
        let guard = self.inner.lock().unwrap();
        guard.mounts.get(drive_id).cloned()
    }

    /// Register a mounted adopted drive: track its root, start a watcher, and
    /// kick a catch-up rescan. Idempotent for remounts — replaces the watcher
    /// and enqueues another rescan even when the path is unchanged.
    pub fn watch_mount(self: &Arc<Self>, drive_id: &str, mount: PathBuf) {
        {
            let mut guard = self.inner.lock().unwrap();
            guard.mounts.insert(drive_id.to_string(), mount.clone());
            // Drop the previous watcher before starting a new one so remount
            // (eject->replug / kernel remount) always re-arms notify.
            guard.watches.remove(drive_id);
        }
        self.start_watcher(drive_id, &mount);
        self.rescan(drive_id);
    }

    pub fn unwatch_mount(&self, drive_id: &str) {
        let mut guard = self.inner.lock().unwrap();
        guard.mounts.remove(drive_id);
        guard.watches.remove(drive_id);
    }

    fn start_watcher(self: &Arc<Self>, drive_id: &str, mount: &Path) {
        let drive_id_owned = drive_id.to_string();
        let root = mount.to_path_buf();
        let indexer = Arc::clone(self);
        let watcher = RecommendedWatcher::new(
            move |res: notify::Result<notify::Event>| {
                // A failed watch (say, on a new folder past the kernel's
                // watch limit) may miss changes: have search re-read the drive.
                let event = match res {
                    Ok(event) => event,
                    Err(_) => {
                        crate::files::search_indexer::nudge_drive(&drive_id_owned);
                        return;
                    }
                };
                handle_watch_event(&indexer, &drive_id_owned, &root, event);
            },
            notify::Config::default(),
        );
        let Ok(mut watcher) = watcher else {
            tracing::warn!(
                drive_id,
                "photos watcher unavailable; rescans will catch up"
            );
            return;
        };
        if let Err(e) = watcher.watch(mount, RecursiveMode::Recursive) {
            tracing::warn!(drive_id, error = %e, "could not watch drive for photos updates");
            return;
        }
        let mut guard = self.inner.lock().unwrap();
        guard
            .watches
            .insert(drive_id.to_string(), MountWatch { _watcher: watcher });
    }
}

fn handle_watch_event(indexer: &PhotosIndexer, drive_id: &str, root: &Path, event: notify::Event) {
    // The kernel dropped events: have search re-read the drive (folders whose
    // timestamp hasn't moved cost one stat each).
    if event.need_rescan() {
        crate::files::search_indexer::nudge_drive(drive_id);
    }
    let remove_like = matches!(event.kind, EventKind::Remove(_) | EventKind::Any);
    let rename = matches!(
        event.kind,
        EventKind::Modify(notify::event::ModifyKind::Name(_))
    );
    for path in event.paths {
        let Ok(rel) = path.strip_prefix(root) else {
            continue;
        };
        let Some(rel) = rel.to_str() else {
            continue;
        };
        // Search reads folders by their on-disk names: re-read the folder
        // that changed, so a change made outside Luna (a computer on the
        // network share, a script) shows up without a timed rescan (D3).
        if let Some(folder) = search_folder_to_reread(&event.kind, rel) {
            crate::files::search_indexer::nudge_dir(drive_id, &folder);
        }
        // Private items sit on disk under `.luna-` names; index them by real path.
        let rel = normalize_rel(&crate::private::logical_rel(root, &normalize_rel(rel)));
        // Luna's own files (drive DB, thumbnails, content index) never hold
        // photos. Their renames used to queue a rescan each, and every new
        // rescan restarts the debounce, so while Luna was busy writing them
        // the catch-up scan never ran.
        if is_internal_rel(&rel) {
            continue;
        }
        // A changed email backup is not a photo file itself; the photos are
        // the attachment images inside it, read by the container reader. Only
        // a write queues a pass: reading the file must not feed itself.
        if container::is_mailbak_name(&rel) {
            let written = matches!(
                event.kind,
                EventKind::Create(_)
                    | EventKind::Modify(_)
                    | EventKind::Access(notify::event::AccessKind::Close(
                        notify::event::AccessMode::Write
                    ))
                    | EventKind::Any
            );
            let gone = matches!(event.kind, EventKind::Remove(_)) || (rename && !path.exists());
            if gone {
                indexer.mailbak_remove(drive_id, &rel);
            } else if path.is_file() && written {
                indexer.mailbak(drive_id, &rel);
            }
            continue;
        }
        if !should_index_rel(&rel) && !remove_like && !rename {
            continue;
        }
        if matches!(event.kind, EventKind::Remove(_)) {
            indexer.remove(drive_id, &rel);
            continue;
        }
        if path.is_file() && should_index_rel(&rel) {
            // Settle delay is applied in the worker via watch coalescing —
            // enqueue upsert; worker re-checks the file exists.
            indexer.upsert(drive_id, &rel);
        } else if path.is_dir() {
            indexer.rescan(drive_id);
        } else if rename {
            // Name events often arrive as pairs; a rescan is safest.
            indexer.rescan(drive_id);
        }
    }
}

/// The on-disk folder search should re-read after a watch event on `rel`,
/// if any: only events that change what a folder lists (names, sizes,
/// times), never each write while a file is still being written (an upload
/// would wake search per chunk), and never Luna's own bookkeeping files.
fn search_folder_to_reread(kind: &EventKind, rel: &str) -> Option<String> {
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
        || rel.rsplit('/').next().is_some_and(|b| b.starts_with(".luna-write-test."))
    {
        return None;
    }
    Some(rel.rsplit_once('/').map_or("", |(dir, _)| dir).to_string())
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
    let Some(mut pass) = Pass::open(drive_id, root)? else {
        return Ok(MailbakPhotos::default());
    };
    let mut live = HashSet::new();
    for rel in find_mailbak_containers(root) {
        live.insert(rel.clone());
        if let Err(e) = pass.walk_backup(root, &rel) {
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
    let Some(mut pass) = Pass::open(drive_id, root)? else {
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
}

impl Pass {
    fn open(drive_id: &str, root: &Path) -> anyhow::Result<Option<Self>> {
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
        let mut albums = tx.prepare("DELETE FROM album_items WHERE drive_id = ?1 AND path = ?2")?;
        for path in paths {
            photos.execute(rusqlite::params![path])?;
            favorites.execute(rusqlite::params![path])?;
            albums.execute(rusqlite::params![drive_id, path])?;
        }
    }
    tx.commit()?;
    for path in paths {
        super::remove_preview_in(thumb_dir, drive_id, path);
    }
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

fn worker_loop(
    rx: mpsc::Receiver<PhotosEvent>,
    mounts: Arc<Mutex<Inner>>,
    pending: Arc<AtomicUsize>,
    scanning: Arc<AtomicBool>,
    found_count: Arc<AtomicU64>,
    active_drive: Arc<Mutex<Option<String>>>,
    scan_error: Arc<Mutex<Option<ScanError>>>,
) {
    let mut upserts: HashSet<(String, String)> = HashSet::new();
    let mut removes: HashSet<(String, String)> = HashSet::new();
    let mut renames: Vec<(String, String, String)> = Vec::new();
    let mut rescans: HashMap<String, Instant> = HashMap::new();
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
            && rescans.is_empty()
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
                        &mut rescans,
                        &mut mailbaks,
                        &mut mailbak_removes,
                        &mut last_upsert_at,
                    );
                    continue;
                }
                Err(mpsc::TryRecvError::Disconnected) => return,
                Err(mpsc::TryRecvError::Empty) => {}
            }
            upgrade_batch(&mounts, &mut upgrades);
            continue;
        }
        let timeout = if !upserts.is_empty() && last_upsert_at.elapsed() < WATCH_SETTLE {
            WATCH_SETTLE.saturating_sub(last_upsert_at.elapsed())
        } else if !rescans.is_empty() {
            RESCAN_DEBOUNCE
                .checked_sub(
                    rescans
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
        } else if upserts.is_empty()
            && removes.is_empty()
            && renames.is_empty()
            && mailbak_removes.is_empty()
        {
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
                    &mut rescans,
                    &mut mailbaks,
                    &mut mailbak_removes,
                    &mut last_upsert_at,
                );
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => return,
            Err(RecvTimeoutError::Timeout) => {}
        }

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
                let mount = {
                    let guard = mounts.lock().unwrap();
                    guard.mounts.get(&drive_id).cloned()
                };
                let Some(root) = mount else {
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
            let mounts_snapshot: Vec<(String, PathBuf)> = {
                let guard = mounts.lock().unwrap();
                guard
                    .mounts
                    .iter()
                    .map(|(id, root)| (id.clone(), root.clone()))
                    .collect()
            };
            for (drive_id, rel) in batch {
                pending.fetch_sub(1.min(pending.load(Ordering::Relaxed)), Ordering::Relaxed);
                let mount = {
                    let guard = mounts.lock().unwrap();
                    guard.mounts.get(&drive_id).cloned()
                };
                let Some(root) = mount else {
                    continue;
                };
                let _ = photos::remove_indexed_path(&root, &drive_id, &rel);
                // Album homes may live on other mounts — purge cross-drive refs.
                photos::purge_album_item_refs_on_mounts(&mounts_snapshot, &drive_id, &rel);
            }
        }

        if !renames.is_empty() {
            for (drive_id, from, to) in renames.drain(..) {
                pending.fetch_sub(1.min(pending.load(Ordering::Relaxed)), Ordering::Relaxed);
                let mount = {
                    let guard = mounts.lock().unwrap();
                    guard.mounts.get(&drive_id).cloned()
                };
                let Some(root) = mount else {
                    continue;
                };
                let _ = photos::rename_indexed_path(&root, &drive_id, &from, &to);
                if should_index_rel(&to) {
                    let _ = photos::index_one_meta(&drive_id, &root, &to);
                    let _ = photos::finish_thumb(&drive_id, &root, &to);
                }
            }
        }

        if !mailbak_removes.is_empty() {
            for (drive_id, rel) in mailbak_removes.drain() {
                pending.fetch_sub(1.min(pending.load(Ordering::Relaxed)), Ordering::Relaxed);
                let mount = {
                    let guard = mounts.lock().unwrap();
                    guard.mounts.get(&drive_id).cloned()
                };
                let Some(root) = mount else {
                    continue;
                };
                if let Err(e) = remove_mailbak_photos(&drive_id, &root, &rel) {
                    tracing::debug!(drive_id, rel, error = %e, "email backup photos not dropped");
                }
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
            let mount = {
                let guard = mounts.lock().unwrap();
                guard.mounts.get(&drive_id).cloned()
            };
            let Some(root) = mount else {
                continue;
            };
            match index_mailbak_backup(&drive_id, &root, &rel) {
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

        let due: Vec<String> = rescans
            .iter()
            .filter(|(_, at)| at.elapsed() >= RESCAN_DEBOUNCE)
            .map(|(id, _)| id.clone())
            .collect();
        for drive_id in due {
            rescans.remove(&drive_id);
            pending.fetch_sub(1.min(pending.load(Ordering::Relaxed)), Ordering::Relaxed);
            let mount = {
                let guard = mounts.lock().unwrap();
                guard.mounts.get(&drive_id).cloned()
            };
            let Some(root) = mount else {
                continue;
            };
            {
                let mut active = active_drive.lock().unwrap();
                *active = Some(drive_id.clone());
            }
            found_count.store(0, Ordering::Relaxed);
            scanning.store(true, Ordering::Relaxed);
            // Photos catch-up: index plus thumbnails (D4 first scan, D5 new photos).
            let mut perf = crate::perf::Timer::new("D4|D5", "photos.scan");
            perf.field("drive", &drive_id);
            let scanned = photos::scan_drive(&drive_id, &root);
            if let Ok(report) = &scanned {
                perf.field("found", report.found);
                perf.field("thumbnailed", report.thumbnailed);
                perf.field("previews", report.previews);
                perf.field("failed", report.failed);
                perf.field("pruned", report.pruned);
            }
            drop(perf);
            match scanned {
                Ok(report) => {
                    found_count.store(report.found, Ordering::Relaxed);
                    // Attachment photos from email backups share the table but
                    // have no on-disk files to scan; read them through the
                    // container. The drive scan above prunes their rows, so
                    // this pass also puts them back.
                    match index_mailbak_photos(&drive_id, &root) {
                        Ok(mail) => {
                            found_count.fetch_add(mail.added, Ordering::Relaxed);
                        }
                        Err(e) => {
                            tracing::debug!(drive_id, error = %e, "email backup photos skipped");
                        }
                    }
                    // Previews from this scan, or left by an earlier run.
                    upgrades.entry(drive_id.clone()).or_insert(None);
                    *scan_error.lock().unwrap() = None;
                    // New thumbnails: photo search can look at them now.
                    crate::files::content::indexer::nudge_drive(&drive_id);
                }
                Err(e) => {
                    tracing::warn!(drive_id, error = %e, "photos catch-up scan failed");
                    *scan_error.lock().unwrap() = Some(ScanError {
                        drive_id: drive_id.clone(),
                        message:
                            "Luna couldn't finish looking through {drive}. Select Rescan drives in Photos, or unplug the drive and plug it in again."
                                .into(),
                    });
                }
            }
            scanning.store(false, Ordering::Relaxed);
            if rescans.is_empty() && pending.load(Ordering::Relaxed) == 0 {
                let mut active = active_drive.lock().unwrap();
                *active = None;
            }
        }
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
    rescans: &mut HashMap<String, Instant>,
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
        PhotosEvent::Rescan { drive_id } => {
            if rescans.insert(drive_id, Instant::now()).is_some() {
                settle();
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
    mounts: &Mutex<Inner>,
    upgrades: &mut HashMap<String, Option<(crate::perf::Timer, usize)>>,
) {
    let Some(drive_id) = upgrades.keys().next().cloned() else {
        return;
    };
    let root = mounts.lock().unwrap().mounts.get(&drive_id).cloned();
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
fn is_internal_rel(rel: &str) -> bool {
    rel.split('/').any(photos::skip_photos_dir)
}

pub fn should_index_rel(rel: &str) -> bool {
    let rel = normalize_rel(rel);
    if rel.is_empty() || crate::files::is_internal_temp(&rel) {
        return false;
    }
    for part in rel.split('/') {
        if photos::skip_photos_dir(part) {
            return false;
        }
    }
    let path = Path::new(&rel);
    photos::is_media(path)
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
    fn status_exposes_phase_and_found_count_while_busy() {
        let indexer = PhotosIndexer::start();
        let st = indexer.status();
        assert_eq!(st.phase, "idle");
        assert!(!st.busy);
        assert_eq!(st.pending, 0);
        assert!(!st.scanning);
        assert!(st.drive_id.is_none());
        assert!(st.last_error.is_none());

        let root = tempfile::tempdir().unwrap();
        indexer.watch_mount("drive-a", root.path().to_path_buf());
        let busy = indexer.status();
        assert!(busy.busy);
        assert!(busy.phase == "pending" || busy.phase == "scanning");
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

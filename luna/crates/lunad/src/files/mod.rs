//! File operations on adopted drives.
//!
//! Every path is resolved through the canonicalizing path jail from
//! `luna-core`; `..`, absolute paths, and symlink escapes are impossible.
//! Writes are temp-file + fsync + atomic-rename so a power cut can never
//! leave a half-written user file.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::db::{self, DriveRow};

#[derive(Debug, Serialize, PartialEq, Eq, Clone)]
pub struct FileEntry {
    pub name: String,
    pub kind: String, // "dir" | "file" | "symlink" | "other"
    pub size: u64,
    pub modified: i64,
    pub hidden: bool,
    /// True while Luna still holds this file in RAM and has not finished
    /// writing it to the drive. UI may show "Saving…".
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub saving: bool,
    /// Luna held this file in RAM but couldn't write it to the drive (it
    /// was unplugged, or the write failed). UI shows "Didn't save".
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub save_failed: bool,
    /// The name the item had before it was trashed — only set on rows
    /// listed inside `.luna-trash`, whose on-disk names carry a
    /// `{nonce}-` prefix.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_name: Option<String>,
    /// Drive-relative path the item lived at before it was trashed, when
    /// `trash_meta` still knows it. Only set inside `.luna-trash`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_path: Option<String>,
    /// Stored target when `kind == "symlink"` — the same value `stat`
    /// reports. Guests (share links) have it scrubbed before the listing
    /// leaves the API: it can be an absolute host path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_target: Option<String>,
    /// The requesting user's capabilities on this entry, stamped by the API
    /// layer ("full+share", "view", "upload", …). Empty when unstamped —
    /// internal producers and guest-link listings never carry it.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub caps: String,
    /// A private folder — a boundary only its owner and the people it is
    /// shared with can reach. Stamped on listings from the drive's
    /// private-item rows.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub private: bool,
    /// An ordinary item protected because a private folder sits above it.
    /// Not set on the private folder itself.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub in_private: bool,
}

/// How many items sit directly inside a folder — folders, files, anything else.
#[derive(Debug, Serialize, PartialEq, Eq, Clone, Copy)]
pub struct ChildCounts {
    pub dirs: u64,
    pub files: u64,
    pub other: u64,
}

/// Recursive totals for a folder: content bytes of real files plus full
/// descendant counts. Built by [`folder_totals`] (filesystem walk) or
/// `index::folder_totals_indexed` (index fast path); both count only what
/// the requester may read.
#[derive(Debug, Default, Serialize, PartialEq, Eq, Clone, Copy)]
pub struct FolderTotals {
    pub bytes: u64,
    pub dirs: u64,
    pub files: u64,
    pub other: u64,
    /// False when the count stopped at a safety bound — every figure is
    /// then a lower bound ("at least"), not a final total.
    pub complete: bool,
}

/// Rich metadata for one path — powers the Properties panel, which has room
/// for far more than a list row can show.
#[derive(Debug, Serialize, PartialEq, Clone)]
pub struct FileStat {
    pub name: String,
    pub kind: String, // "dir" | "file" | "symlink" | "other"
    pub size: u64,
    pub modified: i64,
    /// Creation time — not every filesystem tracks it (FAT32 doesn't).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created: Option<i64>,
    pub hidden: bool,
    /// Stored target when `kind == "symlink"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link_target: Option<String>,
    /// Direct children — only filled for folders.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<ChildCounts>,
    /// True while Luna still holds this file in RAM and has not finished
    /// writing it to the drive.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub saving: bool,
    /// Can the requesting user change (rename/move/delete) this item.
    pub writable: bool,
    /// Original drive-relative path for items sitting in `.luna-trash`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trashed_from: Option<String>,
    /// The pre-trash name for top-level trash entries (nonce prefix
    /// stripped) — the UI shows this instead of the on-disk name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_name: Option<String>,
    /// Recursive size + counts for folders — `None` when the tree was too
    /// large to count quickly, or for non-folders.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub totals: Option<FolderTotals>,
    /// The requesting user's capabilities on this path, stamped by the API
    /// layer. Empty when unstamped.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub caps: String,
    /// A private folder (see [`FileEntry::private`]).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub private: bool,
    /// Protected because a private folder sits above this path — not a
    /// boundary itself (see [`FileEntry::in_private`]).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub in_private: bool,
}

/// One row in the drive's trash dir, with the path it came from when metadata
/// exists. Test-only: the API lists trash through `list_trash_dir`.
#[cfg(test)]
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct TrashEntry {
    pub name: String,
    pub kind: String,
    pub size: u64,
    pub modified: i64,
    /// Drive-relative path before the item was trashed (empty when unknown).
    pub original_path: String,
    /// A private item: it answers to its owner, wherever it came from.
    pub private: bool,
}

/// Stable API-facing alias for the drive's real `.luna-<uuid>-trash`
/// directory — responses and requests use `.luna-trash` so the on-disk
/// prefix never leaks into the web API contract.
pub const TRASH_API_ALIAS: &str = ".luna-trash";

/// Shown when the drive row exists and the mount is there, but Luna could not
/// rebuild the `.luna-<uuid>.sqlite3` microdb it keeps on the drive. This is
/// not an unplug, and nothing on the drive is lost.
pub const MISSING_DRIVE_DB_MSG: &str = "Luna can't write its database to this drive, but your files are still on it. Free up space or check the drive's write-lock switch, then try again.";

/// Shown when a file operation reaches an encrypted drive whose container is
/// not open. Nothing is wrong with the drive: it needs its password.
pub const DRIVE_LOCKED_MSG: &str = "This drive is locked. Enter its password to open its files.";

/// Shown when a file operation reaches a drive that Luna is erasing. The
/// drive is plugged in; telling someone to unplug it mid-erase would be harmful.
pub const DRIVE_ERASING_MSG: &str =
    "Luna is erasing this drive right now. Try again when it finishes.";

#[derive(Debug, thiserror::Error)]
pub enum FilesError {
    #[error(
        "Luna can't find this drive. Make sure it is plugged in, or unplug it and plug it in again."
    )]
    UnknownDrive,
    /// The drive is here and healthy, but its container is not open.
    #[error("{}", DRIVE_LOCKED_MSG)]
    Locked,
    /// The drive is plugged in, but Luna is erasing it.
    #[error("{}", DRIVE_ERASING_MSG)]
    Erasing,
    #[error("{}", MISSING_DRIVE_DB_MSG)]
    MissingDriveDb,
    #[error("{0}")]
    Path(luna_core::path::PathError),
    #[error("{0}")]
    Io(#[source] std::io::Error),
    #[error("{}", HOLDS_PRIVATE_MSG)]
    HoldsPrivate(Vec<crate::private::Item>),
    #[error("{0}")]
    Db(#[source] anyhow::Error),
}

/// Shown wherever a refusal cannot say whose items are inside.
pub const HOLDS_PRIVATE_MSG: &str =
    "This folder can't be deleted because it holds items you can't see. An Admin can help.";

/// Private items that make a delete of `rel` (a real path) refuse: every
/// private item at or below it, unless `rel` is itself inside a private item
/// (that item's own boundary carries what is below it, so deleting it takes
/// nothing out from under anyone else).
pub fn private_inside(root: &Path, rel: &str) -> Vec<crate::private::Item> {
    if crate::private::boundary_for(root, rel).is_some() {
        return Vec::new();
    }
    crate::private::under(root, rel)
}

/// [`private_inside`] for a drive id and an API path (trash alias included).
pub fn private_held(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Vec<crate::private::Item> {
    let Ok(drive) = drive_root(conn, drive_id) else {
        return Vec::new();
    };
    let root = PathBuf::from(&drive.mount_point);
    let Ok(rel) = canonical_rel(rel) else {
        return Vec::new();
    };
    private_inside(&root, &real_rel(&root, &rel))
}

impl From<luna_core::path::PathError> for FilesError {
    fn from(e: luna_core::path::PathError) -> Self {
        FilesError::Path(e)
    }
}

pub(crate) use luna_core::path::{
    resolve_child, resolve_child_nofollow, resolve_for_create_nofollow,
};

/// The name a file goes by: its own, or for a private item (stored under a
/// `.luna-` name) the real one. Names, extensions and types come from this,
/// never from the storage name.
pub fn leaf_of(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    if crate::drives::layout::Layout::is_luna_name(name) {
        return crate::private::name_for_disk(name);
    }
    Some(name.to_string())
}

/// Where `name` lives in the folder at `dir`: its own path, or the
/// `.luna-` entry of the private item that has that name.
pub fn entry_path(dir: &Path, name: &str) -> PathBuf {
    match crate::private::entry_in(dir, name) {
        Some(disk) => dir.join(disk),
        None => dir.join(name),
    }
}

/// Is `name` taken in the folder at `dir`, by a plain or a private item?
pub fn name_taken(dir: &Path, name: &str) -> bool {
    entry_path(dir, name).symlink_metadata().is_ok()
}

/// Create a new directory at `dest`, failing when the name is taken —
/// including by a private item, which sits under another name on disk.
pub fn create_dir_new(dest: &Path) -> std::io::Result<()> {
    if crate::private::sibling_clash(dest) {
        return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists));
    }
    std::fs::create_dir(dest)
}

fn already_exists() -> FilesError {
    FilesError::Io(std::io::Error::from(std::io::ErrorKind::AlreadyExists))
}

pub fn drive_root(conn: &rusqlite::Connection, drive_id: &str) -> Result<DriveRow, FilesError> {
    crate::private::install();
    let drive = db::get_drive(conn, drive_id)
        .map_err(FilesError::Db)?
        .ok_or(FilesError::UnknownDrive)?;
    // Every file operation in Luna goes through here, so this is the whole
    // gate: browse, uploads, WebDAV, photos, search and backups all stop at a
    // locked drive without knowing it exists. It comes BEFORE the mount-point
    // check: a locked drive has no mount point, and "Luna can't find this
    // drive" would be untrue for a drive that is sitting right there and needs
    // a password. A drive being locked right now counts as locked: between the
    // unmount and the database update its mount folder is empty.
    if drive.locked || crate::drives::crypt::vault::drive_is_locking(drive_id) {
        return Err(FilesError::Locked);
    }
    // A drive being erased is unmounted, so its mount folder is an empty folder
    // on the system disk. Nothing may read or write there. This comes before the
    // mount-point check: "can't find this drive, unplug it" is untrue mid-erase,
    // and unplugging then would be harmful.
    if crate::drives::format::drive_is_formatting(drive_id) {
        return Err(FilesError::Erasing);
    }
    // An unplugged or ejected drive keeps its old mount path in the row;
    // reading it would only find an empty folder and blame the drive's
    // database. Say it is not connected instead.
    if drive.mount_point.is_empty() || drive.state == "missing" || drive.state == "ejected" {
        return Err(FilesError::UnknownDrive);
    }
    Ok(drive)
}

/// The identity a rebuilt microdb carries: the drive Luna already knows, never
/// a new one.
fn drive_marker(drive: &DriveRow) -> luna_core::marker::Marker {
    luna_core::marker::Marker::new(drive.id.clone(), drive.label.clone())
}

/// Rebuild the drive's missing microdb, reusing the `.luna-<uuid>` prefix its
/// trash, thumbnails and backups still carry.
///
/// Only called for the "no marker file" case — a microdb that exists but
/// cannot be read is never replaced. A rebuild that fails (read-only drive, no
/// space) is [`FilesError::MissingDriveDb`]: the drive is here, Luna just
/// cannot write its own bookkeeping back onto it.
fn heal_drive_db(drive: &DriveRow) -> Result<rusqlite::Connection, FilesError> {
    match crate::drives::drive_db::rebuild(Path::new(&drive.mount_point), &drive_marker(drive)) {
        Ok(conn) => Ok(conn),
        Err(e) => {
            // Without this the reason the rebuild failed is nowhere in the log.
            tracing::warn!(drive = %drive.id, error = %e, "could not rebuild a drive's missing database");
            Err(FilesError::MissingDriveDb)
        }
    }
}

pub(crate) fn open_drive_db(drive: &DriveRow) -> Result<rusqlite::Connection, FilesError> {
    match crate::drives::drive_db::open(Path::new(&drive.mount_point)) {
        Ok(conn) => Ok(conn),
        // The microdb file is gone, but Luna still knows this drive: rebuild it
        // under the same id and label, beside the trash and thumbnails its old
        // `.luna-<uuid>` prefix left behind. That is the "remove this drive,
        // then add it again" repair, done automatically. A corrupt or unreadable
        // microdb is not this case and keeps failing.
        Err(err) if crate::drives::drive_db::is_no_marker(&err) => heal_drive_db(drive),
        Err(err) => Err(files_error_from_drive_db(err)),
    }
}

/// Make sure the drive's microdb is there before a read that needs its
/// `.luna-<uuid>` prefix but never opens the database — trash, which reads the
/// directory that prefix names. Without it the trash dir cannot be found at
/// all, and an empty listing would claim there is nothing in it.
pub fn ensure_drive_db(conn: &rusqlite::Connection, drive_id: &str) -> Result<(), FilesError> {
    let drive = drive_root(conn, drive_id)?;
    if crate::drives::drive_db::find_db_file(Path::new(&drive.mount_point)).is_some() {
        return Ok(());
    }
    heal_drive_db(&drive).map(|_| ())
}

/// A microdb Luna could not rebuild is its own failure. Other database
/// problems stay [`FilesError::Db`].
fn files_error_from_drive_db(err: anyhow::Error) -> FilesError {
    if crate::drives::drive_db::is_no_marker(&err) {
        FilesError::MissingDriveDb
    } else {
        FilesError::Db(err)
    }
}

/// List one directory. Directories first, then case-insensitive by name.
///
/// Serves from the in-RAM listing cache when trusted, else the SQLite index
/// whenever the directory mtime matches; any change (Luna, WebDAV, or direct
/// access) falls back to one fresh read_dir. Dirty in-flight writes are
/// overlaid so Files sees saves immediately.
pub fn list_dir(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<Vec<FileEntry>, FilesError> {
    list_dir_with_cache(conn, drive_id, rel, None)
}

/// Like [`list_dir`], optionally using the process RAM cache.
pub fn list_dir_with_cache(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    cache: Option<&crate::drives::ram_cache::RamCache>,
) -> Result<Vec<FileEntry>, FilesError> {
    list_dir_with_cache_at(&drive_root(conn, drive_id)?, rel, cache)
}

/// [`list_dir_with_cache`] for a drive row already in hand, so the caller can
/// release the central database lock before touching the drive.
pub fn list_dir_with_cache_at(
    drive: &DriveRow,
    rel: &str,
    cache: Option<&crate::drives::ram_cache::RamCache>,
) -> Result<Vec<FileEntry>, FilesError> {
    let rel = canonical_rel(rel)?;
    let mut entries = list_dir_unstamped(drive, &rel, cache)?;
    // The index and RAM cache hold names only; which entries are private
    // comes from the drive's rows, so it is always current.
    let root = PathBuf::from(&drive.mount_point);
    let parent = real_rel(&root, &rel);
    let private = crate::private::children_of(&root, &parent);
    let in_private = crate::private::boundary_for(&root, &parent).is_some();
    if !private.is_empty() || in_private {
        let names: std::collections::HashSet<&str> = private.values().map(|i| i.name()).collect();
        for entry in &mut entries {
            entry.private = names.contains(entry.name.as_str());
            entry.in_private = in_private && !entry.private;
        }
    }
    Ok(entries)
}

fn list_dir_unstamped(
    drive: &DriveRow,
    rel: &str,
    cache: Option<&crate::drives::ram_cache::RamCache>,
) -> Result<Vec<FileEntry>, FilesError> {
    let drive_id = drive.id.as_str();
    let root = PathBuf::from(&drive.mount_point);
    let rel = real_rel(&root, rel).into_owned();
    if is_internal_temp(&rel) || rel_resolves_to_internal_temp(&root, &rel) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "not found",
        )));
    }
    let dir = resolve_child(&root, rel.as_ref())?;
    if !dir.is_dir() {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotADirectory,
            "not a directory",
        )));
    }

    // Hot path: trust a very recent RAM listing without touching USB mtime.
    if let Some(cache) = cache
        && let Some(mut entries) = cache.get_listing(drive_id, &rel, None)
    {
        cache.overlay_dirty_listing(drive_id, &rel, &mut entries);
        return Ok(entries);
    }

    let meta = std::fs::metadata(&dir).map_err(FilesError::Io)?;
    // Nanosecond stamp, not seconds: a whole-second comparison would hide
    // any write that lands in the same second as the last index fill.
    let mtime = index::dir_stamp(&meta);

    if let Some(cache) = cache
        && let Some(mut entries) = cache.get_listing(drive_id, &rel, Some(mtime))
    {
        cache.overlay_dirty_listing(drive_id, &rel, &mut entries);
        return Ok(entries);
    }

    let drive_conn = open_drive_db(drive)?;
    let mut entries = if let Some(entries) =
        crate::files::index::fresh_entries(&drive_conn, drive_id, &rel, mtime)
    {
        entries
    } else {
        let entries = read_dir_entries_in(
            &dir,
            &crate::private::children_of(&root, &rel),
            crate::private::boundary_for(&root, &rel).is_some(),
        )?;
        let _ = crate::files::index::replace_dir(&drive_conn, drive_id, &rel, mtime, &entries);
        entries
    };

    if let Some(cache) = cache {
        cache.put_listing(drive_id, &rel, mtime, entries.clone());
        cache.overlay_dirty_listing(drive_id, &rel, &mut entries);
    }
    Ok(entries)
}

/// Read one directory into sorted entries, showing each private item under
/// its real name.
/// `private` maps on-disk names to rows (see [`crate::private::children_of`]);
/// any other `.luna-` entry stays hidden, so a private entry with no row is
/// hidden from everyone.
/// `dir_in_private` says the directory being listed sits at or below a
/// private boundary — every ordinary child is then "in a private folder".
pub fn read_dir_entries_in(
    dir: &Path,
    private: &std::collections::HashMap<String, crate::private::Item>,
    dir_in_private: bool,
) -> Result<Vec<FileEntry>, FilesError> {
    let mut entries = Vec::new();
    let read = std::fs::read_dir(dir).map_err(FilesError::Io)?;
    for entry in read {
        let entry = entry.map_err(FilesError::Io)?;
        // Skip names that aren't losslessly UTF-8: a lossy mangle would show a
        // file the UI can never resolve back to its real bytes (stranding it),
        // and two distinct names could collide in the index.
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        let meta = entry.metadata().map_err(FilesError::Io)?;
        let item = private.get(name);
        if item.is_none() && is_internal_temp(name) {
            continue;
        }
        let shown = item.map_or(name, |i| i.name());
        let kind = if meta.file_type().is_dir() {
            "dir"
        } else if meta.file_type().is_symlink() {
            "symlink"
        } else if meta.file_type().is_file() {
            "file"
        } else {
            "other"
        };
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let link_target = if meta.file_type().is_symlink() {
            std::fs::read_link(entry.path())
                .ok()
                .map(|t| t.to_string_lossy().into_owned())
        } else {
            None
        };
        entries.push(FileEntry {
            hidden: luna_core::scan::is_hidden_name(shown),
            name: shown.to_string(),
            kind: kind.to_string(),
            size: meta.len(),
            modified,
            saving: false,
            save_failed: false,
            original_name: None,
            original_path: None,
            link_target,
            caps: String::new(),
            private: item.is_some(),
            in_private: dir_in_private && item.is_none(),
        });
    }

    // Folders first, then case-insensitively by name. The lowercase name is
    // built once per entry, not once per comparison.
    entries.sort_by_cached_key(|e| (e.kind != "dir", e.name.to_lowercase()));
    Ok(entries)
}

/// Forget the indexed listings a write may have invalidated: `api_rel`'s
/// parent directory plus `api_rel` itself and its indexed subtree (renames
/// and deletes of a folder). The dir-mtime freshness check alone cannot see
/// writes inside the filesystem's timestamp granularity — one second is
/// common, two on FAT32 — so every Luna write that lands must call this.
/// Best-effort: an unreadable microdb leaves the mtime guard as backstop.
pub fn note_write(conn: &rusqlite::Connection, drive_id: &str, api_rel: &str) {
    crate::drives::ram_cache::note_drive_write(drive_id);
    let Ok(drive) = drive_root(conn, drive_id) else {
        return;
    };
    note_write_at(&drive, drive_id, api_rel);
}

/// [`note_write`] for a drive row already in hand.
pub fn note_write_at(drive: &DriveRow, drive_id: &str, api_rel: &str) {
    crate::drives::ram_cache::note_drive_write(drive_id);
    let Ok(dconn) = open_drive_db(drive) else {
        return;
    };
    let root = PathBuf::from(&drive.mount_point);
    let api_rel = canonical_rel(api_rel).unwrap_or_else(|_| api_rel.to_string());
    let rel = real_rel(&root, &api_rel);
    let parent = rel.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
    let _ = index::forget_dir(&dconn, drive_id, parent);
    let _ = index::forget_dir_tree(&dconn, drive_id, &rel);
}

/// If a write failed because the drive is read-only, transition the drive to
/// `readonly` so every later attempt fails fast and the UI can say what
/// happened in plain language. A merely full drive stays as it is: it is not
/// read-only, the request already says "This drive is full", and the drive
/// is fine again the moment something is deleted (the periodic check would
/// otherwise keep calling it read-only for up to a quarter of an hour).
pub fn note_write_failure(conn: &rusqlite::Connection, drive_id: &str, error: &str) {
    let lower = error.to_ascii_lowercase();
    if lower.contains("read-only") || lower.contains("readonly") {
        let _ = crate::db::set_drive_state(conn, drive_id, "readonly");
    }
}

/// Resolve any existing path (file or directory) inside a drive.
pub fn resolve_any(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<(PathBuf, std::fs::Metadata), FilesError> {
    resolve_any_ex(conn, drive_id, rel, false)
}

/// Like [`resolve_any`], but the `.luna-trash` alias resolves into the
/// drive's real trash dir. Read paths only — writes stay rejected.
pub fn resolve_any_including_trash(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<(PathBuf, std::fs::Metadata), FilesError> {
    resolve_any_ex(conn, drive_id, rel, true)
}

fn resolve_any_ex(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    allow_trash: bool,
) -> Result<(PathBuf, std::fs::Metadata), FilesError> {
    resolve_any_at(&drive_root(conn, drive_id)?, rel, allow_trash)
}

/// [`resolve_any`] (or, with `allow_trash`, [`resolve_any_including_trash`])
/// for a drive row already in hand.
pub fn resolve_any_at(
    drive: &DriveRow,
    rel: &str,
    allow_trash: bool,
) -> Result<(PathBuf, std::fs::Metadata), FilesError> {
    let root = PathBuf::from(&drive.mount_point);
    let rel = canonical_rel(rel)?;
    let real = real_rel(&root, &rel).into_owned();
    // Trash resolves through the `.luna-trash` API alias only — a raw
    // `{prefix}-trash` name would reach any entry with no origin check.
    if (is_internal_temp(&real) || rel_resolves_to_internal_temp(&root, &real))
        && !(allow_trash && is_trash_api(&rel))
    {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "not found",
        )));
    }
    let path = resolve_child(&root, real.as_ref())?;
    let meta = std::fs::metadata(&path).map_err(FilesError::Io)?;
    Ok((path, meta))
}

/// Stat one path (file, folder, or symlink) inside a drive.
///
/// `children` counts a folder's direct contents unfiltered — API callers that
/// owe per-user visibility should recount from their filtered listing.
/// `writable` and `trashed_from` are request context the caller fills in.
pub fn stat(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<FileStat, FilesError> {
    stat_at(&drive_root(conn, drive_id)?, rel)
}

/// Identity token for the photo index row at `rel`, paired with its indexed
/// mtime. The token string is the one `photoIdentityToken` builds in
/// PhotosPage.jsx from the row the client listed. A delete that carries it can
/// only move the file that row describes. The whole-second mtime is only a
/// backstop; [`photo_identity_matches`] also checks the full on-disk identity
/// captured while the row was fresh, so a same-size replacement written in the
/// same second cannot inherit the selection.
pub fn photo_index_identity(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<Option<(String, i64)>, FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let dconn = crate::drives::drive_db::open(&root).map_err(files_error_from_drive_db)?;
    photo_index_identity_at(&dconn, rel)
}

/// [`photo_index_identity`] for a drive database connection already in hand.
/// The indexer uses this after a rename to rebuild the row's capture token.
pub fn photo_index_identity_at(
    dconn: &rusqlite::Connection,
    rel: &str,
) -> Result<Option<(String, i64)>, FilesError> {
    use rusqlite::OptionalExtension;
    let mut stmt = dconn
        .prepare(
            "SELECT name, size, COALESCE(NULLIF(taken_at, 0), mtime), kind, width, height,
                    camera_make, camera_model, lens, MAX(iso, 0), flash, MAX(duration_secs, 0), mtime
             FROM photos WHERE path = ?1",
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    stmt.query_row(rusqlite::params![rel], |row| {
        let name: String = row.get(0)?;
        let size: i64 = row.get(1)?;
        let taken_at: i64 = row.get(2)?;
        let kind: String = row.get(3)?;
        let width: i64 = row.get(4)?;
        let height: i64 = row.get(5)?;
        let camera_make: String = row.get(6)?;
        let camera_model: String = row.get(7)?;
        let lens: String = row.get(8)?;
        let iso: i64 = row.get(9)?;
        let flash: i64 = row.get(10)?;
        let duration_secs: i64 = row.get(11)?;
        let mtime: i64 = row.get(12)?;
        Ok((
            [
                name,
                size.to_string(),
                taken_at.to_string(),
                kind,
                width.to_string(),
                height.to_string(),
                camera_make,
                camera_model,
                lens,
                iso.to_string(),
                flash.to_string(),
                duration_secs.to_string(),
            ]
            .join("\0"),
            mtime,
        ))
    })
    .optional()
    .map_err(|e| FilesError::Db(e.into()))
}

/// Full identity of the entry a listed photo row described, captured before
/// the row could go stale. Display metadata can be copied onto a replacement;
/// the device, inode and byte hash of the original cannot. The row's listing
/// token is deliberately not part of this proof: thumbnails and the undated
/// fallback change that token after indexing without changing the file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhotoEntryIdentity {
    pub dev: u64,
    pub ino: u64,
    pub size: u64,
    pub hash: String,
    pub mtime: (i64, i64),
    pub ctime: (i64, i64),
}

impl PhotoEntryIdentity {
    fn from_proof(proof: &SourceContent) -> Self {
        Self {
            dev: proof.dev,
            ino: proof.ino,
            size: proof.size,
            hash: proof.hash.clone(),
            mtime: proof.mtime,
            ctime: proof.ctime,
        }
    }

    fn matches_proof(&self, proof: &SourceContent) -> bool {
        self == &Self::from_proof(proof)
    }
}

const PHOTO_IDENTITIES_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS photo_identities (
     path TEXT NOT NULL,
     generation TEXT NOT NULL,
     token TEXT NOT NULL,
     dev INTEGER NOT NULL,
     ino INTEGER NOT NULL,
     size INTEGER NOT NULL,
     hash TEXT NOT NULL,
     mtime_sec INTEGER NOT NULL,
     mtime_nsec INTEGER NOT NULL,
     ctime_sec INTEGER NOT NULL,
     ctime_nsec INTEGER NOT NULL,
     PRIMARY KEY (path, generation)
 )";

/// Opaque name for one on-disk generation of a listed photo. Stored when the
/// photo is indexed, returned to the browser with the listing row and sent back
/// on delete, so a capture is bound to the file that generation described
/// rather than to a path alone.
pub fn photo_generation(proof: &SourceContent) -> String {
    format!(
        "{}:{}:{}:{}:{}:{}:{}:{}",
        proof.dev,
        proof.ino,
        proof.size,
        proof.hash,
        proof.mtime.0,
        proof.mtime.1,
        proof.ctime.0,
        proof.ctime.1
    )
}

fn photo_identity_table_exists(conn: &rusqlite::Connection) -> Result<bool, FilesError> {
    conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'photo_identities'",
        [],
        |row| row.get::<_, i64>(0),
    )
    .map(|n| n > 0)
    .map_err(|e| FilesError::Db(e.into()))
}

/// Does the indexed capture still describe this file? Only metadata is read:
/// the indexer asks before skipping a rescan, and hashing every cached photo
/// would defeat the cache. A row moved to a new path has no capture there, so
/// it is indexed again instead of keeping a proof recorded for the old path.
pub fn photo_index_capture_matches(
    dconn: &rusqlite::Connection,
    rel: &str,
    generation: &str,
    meta: &std::fs::Metadata,
) -> Result<bool, FilesError> {
    use rusqlite::OptionalExtension;
    if generation.is_empty() || !photo_identity_table_exists(dconn)? {
        return Ok(false);
    }
    let stored: Option<(i64, i64, i64, i64, i64, i64, i64)> = dconn
        .query_row(
            "SELECT dev, ino, size, mtime_sec, mtime_nsec, ctime_sec, ctime_nsec
             FROM photo_identities WHERE path = ?1 AND generation = ?2",
            rusqlite::params![rel, generation],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )
        .optional()
        .map_err(|e| FilesError::Db(e.into()))?;
    let Some((dev, ino, size, mtime_sec, mtime_nsec, ctime_sec, ctime_nsec)) = stored else {
        return Ok(false);
    };
    let (now_dev, now_ino) = entry_identity(meta);
    let ((now_mtime_sec, now_mtime_nsec), (now_ctime_sec, now_ctime_nsec)) = change_times(meta);
    Ok(dev as u64 == now_dev
        && ino as u64 == now_ino
        && size as u64 == meta.len()
        && (mtime_sec, mtime_nsec) == (now_mtime_sec, now_mtime_nsec)
        && (ctime_sec, ctime_nsec) == (now_ctime_sec, now_ctime_nsec))
}

/// Does the capture recorded for `rel`/`generation` name the same bytes as
/// `proof`? A rename keeps device, inode, length and content but changes ctime,
/// so the indexer uses this before carrying a thumbnail onto the new path. A
/// replacement of the same size cannot pass it.
pub fn photo_capture_matches_content(
    dconn: &rusqlite::Connection,
    rel: &str,
    generation: &str,
    proof: &SourceContent,
) -> Result<bool, FilesError> {
    use rusqlite::OptionalExtension;
    if generation.is_empty() || !photo_identity_table_exists(dconn)? {
        return Ok(false);
    }
    let stored: Option<(i64, i64, i64, String)> = dconn
        .query_row(
            "SELECT dev, ino, size, hash FROM photo_identities WHERE path = ?1 AND generation = ?2",
            rusqlite::params![rel, generation],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(stored.is_some_and(|(dev, ino, size, hash)| {
        dev as u64 == proof.dev
            && ino as u64 == proof.ino
            && size as u64 == proof.size
            && hash == proof.hash
    }))
}

/// Drop captures for a path whose file is gone. A stale selection must not
/// keep a proof that could vouch for a replacement written there later.
pub fn forget_photo_identity(dconn: &rusqlite::Connection, rel: &str) -> Result<(), FilesError> {
    if !photo_identity_table_exists(dconn)? {
        return Ok(());
    }
    dconn
        .execute(
            "DELETE FROM photo_identities WHERE path = ?1",
            rusqlite::params![rel],
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Carry a photo's capture to its new path when the file is renamed. Rename
/// keeps the same bytes and inode, so the recorded proof and generation still
/// describe it; only the path the browser sends back changes.
pub fn move_photo_identity(
    dconn: &rusqlite::Connection,
    from: &str,
    to: &str,
) -> Result<(), FilesError> {
    use rusqlite::OptionalExtension;
    if from == to || !photo_identity_table_exists(dconn)? {
        return Ok(());
    }
    let stored: Option<(String, String, i64, i64, i64, String, i64, i64, i64, i64)> = dconn
        .query_row(
            "SELECT generation, token, dev, ino, size, hash, mtime_sec, mtime_nsec, ctime_sec, ctime_nsec
             FROM photo_identities WHERE path = ?1",
            rusqlite::params![from],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                    row.get(9)?,
                ))
            },
        )
        .optional()
        .map_err(|e| FilesError::Db(e.into()))?;
    let Some((
        generation,
        token,
        dev,
        ino,
        size,
        hash,
        mtime_sec,
        mtime_nsec,
        ctime_sec,
        ctime_nsec,
    )) = stored
    else {
        return Ok(());
    };
    let tx = dconn
        .unchecked_transaction()
        .map_err(|e| FilesError::Db(e.into()))?;
    tx.execute(
        "DELETE FROM photo_identities WHERE path = ?1",
        rusqlite::params![from],
    )
    .map_err(|e| FilesError::Db(e.into()))?;
    tx.execute(
        "INSERT OR REPLACE INTO photo_identities
             (path, generation, token, dev, ino, size, hash, mtime_sec, mtime_nsec, ctime_sec, ctime_nsec)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        rusqlite::params![
            to, generation, token, dev, ino, size, hash, mtime_sec, mtime_nsec, ctime_sec,
            ctime_nsec
        ],
    )
    .map_err(|e| FilesError::Db(e.into()))?;
    tx.commit().map_err(|e| FilesError::Db(e.into()))
}

/// Drop a capture table left by an older build. A row keyed by path alone
/// would keep vouching for a file long after a restore or edit replaced it.
fn ensure_photo_identity_schema(dconn: &rusqlite::Connection) -> Result<(), FilesError> {
    use rusqlite::OptionalExtension;
    let schema: Option<String> = dconn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'photo_identities'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| FilesError::Db(e.into()))?;
    if let Some(schema) = schema
        && !schema.contains("PRIMARY KEY (path, generation)")
    {
        dconn
            .execute_batch("DROP TABLE photo_identities")
            .map_err(|e| FilesError::Db(e.into()))?;
    }
    dconn
        .execute_batch(PHOTO_IDENTITIES_SCHEMA)
        .map_err(|e| FilesError::Db(e.into()))
}

fn photo_identity_conn(
    conn: &rusqlite::Connection,
    drive_id: &str,
) -> Result<(PathBuf, rusqlite::Connection), FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let dconn = crate::drives::drive_db::open(&root).map_err(files_error_from_drive_db)?;
    Ok((root, dconn))
}

/// Generation the indexer recorded for the photo row at `rel`. A listing sends
/// this with the row, so no per-row content read is needed while a page arrives.
pub fn photo_index_generation(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<Option<String>, FilesError> {
    use rusqlite::OptionalExtension;
    let (_, dconn) = photo_identity_conn(conn, drive_id)?;
    let has_column = dconn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('photos') WHERE name = 'generation'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map(|n| n > 0)
        .unwrap_or(false);
    if !has_column {
        return Ok(None);
    }
    dconn
        .query_row(
            "SELECT COALESCE(generation, '') FROM photos WHERE path = ?1",
            rusqlite::params![rel],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| FilesError::Db(e.into()))
}

/// Persist the proof taken while a photo was indexed. Called on the drive
/// database connection by the indexer, under the same write that stores the
/// row, so the generation a listing returns always names the file in that row.
pub fn record_indexed_photo_identity(
    dconn: &rusqlite::Connection,
    rel: &str,
    token: &str,
    proof: &SourceContent,
) -> Result<String, FilesError> {
    ensure_photo_identity_schema(dconn)?;
    let generation = photo_generation(proof);
    // A re-index replaces the file at this path; captures for the earlier
    // generation must stop vouching for the path immediately.
    dconn
        .execute(
            "DELETE FROM photo_identities WHERE path = ?1 AND generation <> ?2",
            rusqlite::params![rel, generation],
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    dconn
        .execute(
            "INSERT OR REPLACE INTO photo_identities
                 (path, generation, token, dev, ino, size, hash, mtime_sec, mtime_nsec, ctime_sec, ctime_nsec)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            rusqlite::params![
                rel,
                generation,
                token,
                proof.dev as i64,
                proof.ino as i64,
                proof.size as i64,
                proof.hash,
                proof.mtime.0,
                proof.mtime.1,
                proof.ctime.0,
                proof.ctime.1,
            ],
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(generation)
}

/// The capture for a delete's generation. A token alone describes copyable
/// display metadata, so it can no longer stand in for the generation: only a
/// named generation can prove which file the listing described.
fn captured_photo_identity(
    dconn: &rusqlite::Connection,
    rel: &str,
    generation: &str,
) -> Result<Option<PhotoEntryIdentity>, FilesError> {
    use rusqlite::OptionalExtension;
    if generation.is_empty() || !photo_identity_table_exists(dconn)? {
        return Ok(None);
    }
    dconn
        .query_row(
            "SELECT dev, ino, size, hash, mtime_sec, mtime_nsec, ctime_sec, ctime_nsec
             FROM photo_identities WHERE path = ?1 AND generation = ?2",
            rusqlite::params![rel, generation],
            |row| {
                Ok(PhotoEntryIdentity {
                    dev: row.get::<_, i64>(0)? as u64,
                    ino: row.get::<_, i64>(1)? as u64,
                    size: row.get::<_, i64>(2)? as u64,
                    hash: row.get(3)?,
                    mtime: (row.get(4)?, row.get(5)?),
                    ctime: (row.get(6)?, row.get(7)?),
                })
            },
        )
        .optional()
        .map_err(|e| FilesError::Db(e.into()))
}

/// Record the on-disk identity of a photo row while the client still sees it.
/// Captures are keyed by file generation, not by path: a restore, edit or
/// replacement supplies a fresh proof, and a stale listing keeps its own
/// capture instead of inheriting the new file's identity. The first proof for
/// one generation wins. The returned generation travels with the listing row
/// and back on delete.
pub fn capture_photo_identity(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    token: &str,
    proof: &SourceContent,
) -> Result<String, FilesError> {
    let current = photo_index_identity(conn, drive_id, rel)?;
    if current.as_ref().is_none_or(|(now, _)| now != token) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "the photo row changed during the identity read",
        )));
    }
    let generation = photo_generation(proof);
    // Only an indexed row can be captured. A row without a generation cannot
    // name the file it described: a later capture at that path would authorize
    // a same-token replacement.
    let indexed = photo_index_generation(conn, drive_id, rel)?;
    if indexed.as_deref().is_none_or(|indexed| indexed.is_empty())
        || indexed.as_deref() != Some(generation.as_str())
    {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "the photo row changed during the identity read",
        )));
    }
    let (_, dconn) = photo_identity_conn(conn, drive_id)?;
    ensure_photo_identity_schema(&dconn)?;
    // Captures for an earlier listed row no longer describe this path. Keep
    // only the current row's generations, so a stale selection has no proof.
    dconn
        .execute(
            "DELETE FROM photo_identities WHERE path = ?1 AND token <> ?2",
            rusqlite::params![rel, token],
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    dconn
        .execute(
            "INSERT OR IGNORE INTO photo_identities
                 (path, generation, token, dev, ino, size, hash, mtime_sec, mtime_nsec, ctime_sec, ctime_nsec)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            rusqlite::params![
                rel,
                generation,
                token,
                proof.dev as i64,
                proof.ino as i64,
                proof.size as i64,
                proof.hash,
                proof.mtime.0,
                proof.mtime.1,
                proof.ctime.0,
                proof.ctime.1,
            ],
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(generation)
}

/// Under the drive lock, does `rel` still hold the entry the listed row named?
/// The index token and its whole-second mtime are checked first, then the
/// capture for the generation the listing returned. A token without a capture
/// cannot prove which file was selected, so it is refused rather than allowed
/// to delete a same-size, same-second replacement. The proof read for this
/// request must match the capture field for field, including content and
/// nanosecond change times.
pub fn photo_identity_matches(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    expected_token: &str,
    generation: Option<&str>,
    proof: Option<&SourceContent>,
) -> Result<bool, FilesError> {
    let Some((current, indexed_mtime)) = photo_index_identity(conn, drive_id, rel)? else {
        return Ok(false);
    };
    if current != expected_token
        || stat(conn, drive_id, rel).is_ok_and(|s| s.modified != indexed_mtime)
    {
        return Ok(false);
    }
    // A delete must name the generation the listing returned. Without it a
    // same-size, same-second replacement could supply its own fresh proof for
    // an indexed row left with an empty generation.
    let Some(generation) = generation.filter(|g| !g.is_empty()) else {
        return Ok(false);
    };
    if photo_index_generation(conn, drive_id, rel)?.as_deref() != Some(generation) {
        return Ok(false);
    }
    let (_, dconn) = photo_identity_conn(conn, drive_id)?;
    let Some(captured) = captured_photo_identity(&dconn, rel, generation)? else {
        return Ok(false);
    };
    Ok(proof.is_some_and(|proof| {
        captured.matches_proof(proof) && generation == photo_generation(proof)
    }))
}

/// [`stat`] for a drive row already in hand.
pub fn stat_at(drive: &DriveRow, rel: &str) -> Result<FileStat, FilesError> {
    let root = PathBuf::from(&drive.mount_point);
    let rel = canonical_rel(rel)?;
    let real = real_rel(&root, &rel).into_owned();
    // Trash entries answer through the `.luna-trash` alias only — a raw
    // `{prefix}-trash` name would stat any entry with no origin check.
    if is_trash_rel(&real) && !is_trash_api(&rel) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "not found",
        )));
    }
    if rel_resolves_to_internal_temp(&root, &real) && !is_trash_api(&rel) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "not found",
        )));
    }
    let rel = real;
    // The trash root is created on the first delete. Until then it is an
    // empty folder, the same answer `list_trash_dir` gives.
    if is_trash_root(&rel)
        && std::fs::symlink_metadata(root.join(rel.trim_matches('/')))
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    {
        return Ok(FileStat {
            name: rel.trim_matches('/').to_string(),
            kind: "dir".into(),
            size: 0,
            modified: 0,
            created: None,
            hidden: true,
            link_target: None,
            children: Some(ChildCounts {
                dirs: 0,
                files: 0,
                other: 0,
            }),
            saving: false,
            writable: false,
            trashed_from: None,
            original_name: None,
            totals: None,
            caps: String::new(),
            private: false,
            in_private: false,
        });
    }
    let (path, leaf) = resolve_leaf(&root, rel.as_ref())?;
    let meta = std::fs::symlink_metadata(&path).map_err(FilesError::Io)?;
    let file_type = meta.file_type();
    let kind = if file_type.is_dir() {
        "dir"
    } else if file_type.is_symlink() {
        "symlink"
    } else if file_type.is_file() {
        "file"
    } else {
        "other"
    };
    let name = leaf;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let created = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64);
    let link_target = if file_type.is_symlink() {
        std::fs::read_link(&path)
            .ok()
            .map(|t| t.to_string_lossy().into_owned())
    } else {
        None
    };
    let children = if file_type.is_dir() {
        let entries = read_dir_entries_in(
            &path,
            &crate::private::children_of(&root, &rel),
            crate::private::boundary_for(&root, &rel).is_some(),
        )?;
        let mut counts = ChildCounts {
            dirs: 0,
            files: 0,
            other: 0,
        };
        for entry in &entries {
            match entry.kind.as_str() {
                "dir" => counts.dirs += 1,
                "file" => counts.files += 1,
                _ => counts.other += 1,
            }
        }
        Some(counts)
    } else {
        None
    };
    Ok(FileStat {
        hidden: name.starts_with('.'),
        name,
        kind: kind.to_string(),
        size: meta.len(),
        modified,
        created,
        link_target,
        children,
        saving: false,
        writable: false,
        trashed_from: None,
        original_name: None,
        totals: None,
        caps: String::new(),
        private: crate::private::item_at(&root, &rel).is_some(),
        in_private: crate::private::item_at(&root, &rel).is_none()
            && crate::private::boundary_for(&root, &rel).is_some(),
    })
}

/// Resolve `rel` to an absolute path without following the leaf itself:
/// canonicalize the parent folder (still jailed to `root`), then join the
/// leaf name on top. Returns the resolved path and the leaf name — a symlink
/// leaf stays a symlink so callers can `symlink_metadata` the entry itself.
fn resolve_leaf(root: &Path, rel: &str) -> Result<(PathBuf, String), FilesError> {
    let trimmed = rel.trim_end_matches('/');
    let requested = Path::new(trimmed);
    if requested.is_absolute() {
        return Err(FilesError::Path(luna_core::path::PathError::Absolute));
    }
    for component in requested.components() {
        if matches!(
            component,
            std::path::Component::ParentDir
                | std::path::Component::Prefix(_)
                | std::path::Component::RootDir
        ) {
            return Err(FilesError::Path(luna_core::path::PathError::Escape));
        }
    }
    let (parent_rel, leaf) = match requested.file_name().and_then(|n| n.to_str()) {
        Some(name) => (
            requested.parent().and_then(|p| p.to_str()).unwrap_or(""),
            name,
        ),
        None => ("", ""),
    };
    let parent = resolve_child(root, parent_rel)?;
    // A private leaf sits on disk under its `.luna-` name.
    let path = if leaf.is_empty() {
        parent
    } else {
        parent.join(
            crate::private::disk_leaf(root, trimmed)
                .as_deref()
                .unwrap_or(leaf),
        )
    };
    Ok((path, leaf.to_string()))
}

/// Identity of the entry `rel` names, taken without following the leaf
/// itself: the parent folder is resolved inside the jail, then the leaf
/// entry is examined with `symlink_metadata`. `Ok(None)` means the leaf
/// itself is a symlink, so no real entry identity exists to capture.
/// A kernel alias spelling of the leaf (a VFAT short name, a hard link)
/// is not a symlink: the lookup returns the entry the alias names, and
/// its identity is the entry's own. Callers that queue work for later
/// capture this at preparation time and refuse a later entry whose
/// identity differs, instead of trusting a path resolved only after a
/// replacement may have happened.
pub(crate) fn nofollow_leaf_identity(
    root: &Path,
    rel: &str,
) -> Result<Option<(u64, u64)>, FilesError> {
    let (path, _) = resolve_leaf(root, rel)?;
    let meta = std::fs::symlink_metadata(&path).map_err(FilesError::Io)?;
    if meta.file_type().is_symlink() {
        return Ok(None);
    }
    Ok(Some(entry_identity(&meta)))
}

/// An open no-follow handle pinning one source entry for as long as a
/// queued job waits and runs. Holding the descriptor keeps the entry's
/// inode allocated, so a filesystem cannot hand its device/inode pair
/// to a replacement created after the original was unlinked: the
/// captured identity cannot be reused underneath the queued job the
/// way a bare `(dev, ino)` pair could. The handle is never read
/// through; it only pins, and its metadata is the captured identity.
#[derive(Debug)]
pub(crate) struct PinnedLeaf {
    handle: std::fs::File,
    identity: (u64, u64),
}

impl PinnedLeaf {
    /// Identity of the pinned entry, re-stat'ed through the held
    /// handle so the value always describes the pinned inode itself.
    pub(crate) fn identity(&self) -> (u64, u64) {
        self.handle
            .metadata()
            .map(|meta| entry_identity(&meta))
            .unwrap_or(self.identity)
    }
}

/// Open the entry `rel` names without following the leaf itself and
/// pin it, resolved exactly as [`nofollow_leaf_identity`]. `Ok(None)`
/// means the leaf itself is a symlink, so no real entry can be pinned.
pub(crate) fn nofollow_leaf_handle(
    root: &Path,
    rel: &str,
) -> Result<Option<PinnedLeaf>, FilesError> {
    let (path, _) = resolve_leaf(root, rel)?;
    let Some(handle) = open_leaf_nofollow(&path)? else {
        return Ok(None);
    };
    let meta = handle.metadata().map_err(FilesError::Io)?;
    if meta.file_type().is_symlink() {
        return Ok(None);
    }
    Ok(Some(PinnedLeaf {
        identity: entry_identity(&meta),
        handle,
    }))
}

/// Open `path` itself, never following a symlink at the leaf. On
/// Linux `O_PATH` pins any entry type without needing read permission
/// on it and keeps even a symlink stat-able through the handle (the
/// caller reads the symlink-ness back from the handle metadata); a
/// mount that refuses `O_PATH` falls back to a plain no-follow read
/// open, where a symlink leaf instead fails with `ELOOP`. Either way
/// a symlink leaf is `Ok(None)`, never the link target's handle.
fn open_leaf_nofollow(path: &Path) -> Result<Option<std::fs::File>, FilesError> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut flags = libc::O_NOFOLLOW | libc::O_CLOEXEC;
    #[cfg(target_os = "linux")]
    {
        flags |= libc::O_PATH;
    }
    let opened = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(flags)
        .open(path);
    match opened {
        Ok(file) => Ok(Some(file)),
        Err(e) if e.raw_os_error() == Some(libc::ELOOP) => Ok(None),
        Err(e) if matches!(e.raw_os_error(), Some(22 | 38 | 95)) => {
            match std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(path)
            {
                Ok(file) => Ok(Some(file)),
                Err(e2) if e2.raw_os_error() == Some(libc::ELOOP) => Ok(None),
                Err(e2) => Err(FilesError::Io(e2)),
            }
        }
        Err(e) => Err(FilesError::Io(e)),
    }
}

/// Upper bound for one size walk — beyond this the answer costs more than a
/// properties panel is worth, so callers show counts only.
const TOTALS_MAX_ENTRIES: u64 = 60_000;
/// Wall-clock bound for the same walk, checked periodically (not per entry).
const TOTALS_TIME_BUDGET: std::time::Duration = std::time::Duration::from_millis(2_500);

/// Recursive totals for the folder at `rel`: content bytes of real files
/// plus full descendant counts.
///
/// `include(dir_rel)` gates which directories contribute their entries —
/// callers pass a per-user read check so restricted content never leaks
/// into a total. Unreadable directories are still descended: a deeper
/// granted folder must not be hidden by its ancestor. Symlinks are never
/// followed, so the walk cannot leave the drive. `Ok(None)` only when `rel`
/// is not a real directory; a tree too large to finish yields a partial
/// (`complete: false`) lower-bound answer rather than nothing.
pub fn folder_totals(
    drive: &DriveRow,
    rel: &str,
    include: &mut impl FnMut(&str) -> bool,
) -> Result<Option<FolderTotals>, FilesError> {
    let root = PathBuf::from(&drive.mount_point);
    let rel = canonical_rel(rel)?;
    let real = real_rel(&root, &rel).into_owned();
    if is_trash_rel(&real) && !is_trash_api(&rel) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "not found",
        )));
    }
    let start = resolve_leaf(&root, real.as_ref())?.0;
    let meta = std::fs::symlink_metadata(&start).map_err(FilesError::Io)?;
    if !meta.file_type().is_dir() {
        return Ok(None);
    }
    Ok(Some(walk_totals(
        &root,
        start,
        real.trim_end_matches('/'),
        include,
        TOTALS_MAX_ENTRIES,
        std::time::Instant::now() + TOTALS_TIME_BUDGET,
    )))
}

/// The walk behind [`folder_totals`], split out so tests can shrink the
/// bounds. `start` must already be verified a real directory.
fn walk_totals(
    root: &Path,
    start: PathBuf,
    start_rel: &str,
    include: &mut impl FnMut(&str) -> bool,
    max_entries: u64,
    deadline: std::time::Instant,
) -> FolderTotals {
    let mut totals = FolderTotals::default();
    let mut seen = 0u64;
    let mut stack = vec![(start_rel.to_string(), start)];
    while let Some((dir_rel, dir)) = stack.pop() {
        let readable = include(&dir_rel);
        let private = crate::private::children_of(root, &dir_rel);
        // Best-effort: a folder deleted or denied mid-walk skips rather than
        // failing the whole count.
        let Ok(read) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in read {
            let Ok(entry) = entry else {
                continue;
            };
            let name = entry.file_name();
            let Some(disk) = name.to_str() else {
                continue;
            };
            let item = private.get(disk);
            if item.is_none() && is_internal_temp(disk) {
                continue;
            }
            let name = item.map_or(disk, |i| i.name());
            seen += 1;
            if seen > max_entries
                || (seen.is_multiple_of(512) && std::time::Instant::now() > deadline)
            {
                // Stopped early — what was counted stands as a lower bound.
                return totals;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let file_type = meta.file_type();
            let child = if dir_rel.is_empty() {
                name.to_string()
            } else {
                format!("{dir_rel}/{name}")
            };
            // A private item counts only for people who may read it.
            let readable = readable && (item.is_none() || include(&child));
            if file_type.is_dir() {
                if readable {
                    totals.dirs += 1;
                }
                stack.push((child, entry.path()));
            } else if readable {
                if file_type.is_file() {
                    totals.files += 1;
                    totals.bytes += meta.len();
                } else {
                    totals.other += 1;
                }
            }
        }
    }
    totals.complete = true;
    totals
}

/// Resolve a file for download/streaming, returning its path and metadata.
pub fn file_path(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<(PathBuf, std::fs::Metadata), FilesError> {
    let (path, meta) = resolve_any(conn, drive_id, rel)?;
    if !meta.is_file() {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a file",
        )));
    }
    Ok((path, meta))
}

/// [`file_path`] / [`file_path_including_trash`] for a drive row already in
/// hand.
pub fn file_path_at(
    drive: &DriveRow,
    rel: &str,
    allow_trash: bool,
) -> Result<(PathBuf, std::fs::Metadata), FilesError> {
    let (path, meta) = resolve_any_at(drive, rel, allow_trash)?;
    if !meta.is_file() {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a file",
        )));
    }
    Ok((path, meta))
}

/// Like [`file_path`], but `.luna-trash` alias paths resolve — reading a
/// trashed file is allowed; writing is not.
pub fn file_path_including_trash(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<(PathBuf, std::fs::Metadata), FilesError> {
    let (path, meta) = resolve_any_including_trash(conn, drive_id, rel)?;
    if !meta.is_file() {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a file",
        )));
    }
    Ok((path, meta))
}

/// The real on-drive rel path for an API path — translates the
/// `.luna-trash` alias into this drive's `{prefix}-trash` name. Callers
/// that open the filesystem directly (open_verified) need the real name;
/// the alias exists only in the API.
pub fn real_rel_path(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<String, FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    Ok(real_rel(&root, &canonical_rel(rel)?).into_owned())
}

/// Cap how many files a folder zip may include (walk DoS guard).
pub const ZIP_MAX_FILES: usize = 50_000;

/// Basename used inside a folder zip and for the `.zip` download name.
pub fn zip_archive_basename(rel: &str) -> String {
    let trimmed = rel.trim_matches('/');
    if trimmed.is_empty() {
        return "drive".into();
    }
    let base = trimmed.rsplit('/').next().unwrap_or(trimmed);
    let cleaned = content_disposition_filename(base);
    if cleaned == "download" {
        "folder".into()
    } else {
        cleaned
    }
}

fn normalize_zip_rel(path: &str) -> String {
    path.trim().replace('\\', "/").trim_matches('/').to_string()
}

/// Write a zip of `rel` (a folder) into `writer`.
///
/// Paths inside the archive are rooted at the folder name (or `drive/` for the
/// drive root). Symlinks and Luna internal folders are skipped. `include_rel`
/// receives each drive-relative path and may exclude entries the caller
/// cannot browse.
pub fn write_folder_zip(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    writer: impl std::io::Write + std::io::Seek,
    include_rel: impl FnMut(&str) -> bool,
) -> Result<usize, FilesError> {
    write_folder_zip_ex(conn, drive_id, rel, writer, include_rel, false)
}

/// Like [`write_folder_zip`], but `.luna-trash` alias paths resolve — a
/// trashed folder can be downloaded before it is purged or put back.
pub fn write_folder_zip_including_trash(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    writer: impl std::io::Write + std::io::Seek,
    include_rel: impl FnMut(&str) -> bool,
) -> Result<usize, FilesError> {
    write_folder_zip_ex(conn, drive_id, rel, writer, include_rel, true)
}

fn write_folder_zip_ex(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    writer: impl std::io::Write + std::io::Seek,
    include_rel: impl FnMut(&str) -> bool,
    allow_trash: bool,
) -> Result<usize, FilesError> {
    let plan = zip_plan(conn, drive_id, rel, allow_trash)?;
    write_zip_from_plan(plan, writer, include_rel)
}

/// What a folder zip needs from the database, gathered up front so the walk
/// and compression that follow can run without holding the database lock.
pub struct ZipPlan {
    folder: PathBuf,
    root: PathBuf,
    rel: String,
    archive_root: String,
    trash_names: std::collections::HashMap<String, String>,
    /// Leave out names the public folder listing hides (dotfiles,
    /// `lost+found`) — the guest's share page never shows them, so its zip
    /// must not hand them over. Member downloads keep the default `false`.
    skip_hidden: bool,
}

impl ZipPlan {
    /// Hide what the public listing hides. Only the public share surface
    /// sets this; a member's own download sees their dotfiles.
    pub fn hiding_hidden(mut self) -> Self {
        self.skip_hidden = true;
        self
    }
}

pub fn zip_plan(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    allow_trash: bool,
) -> Result<ZipPlan, FilesError> {
    let rel = canonical_rel(rel)?;
    let (folder, meta) = resolve_any_ex(conn, drive_id, &rel, allow_trash)?;
    if !meta.is_dir() {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a directory",
        )));
    }
    let root = PathBuf::from(drive_root(conn, drive_id)?.mount_point);

    // A top-level trash entry's on-disk name carries a `{nonce}-` prefix —
    // the zip should be named after what the folder used to be called.
    let archive_root = match rel.strip_prefix(&format!("{TRASH_API_ALIAS}/")) {
        Some(rest) if !rest.contains('/') => {
            content_disposition_filename(&original_name_from_trash(rest))
        }
        _ => zip_archive_basename(&rel),
    };
    // Zipping the trash root itself gives each top-level entry its real
    // name inside the archive instead of `{nonce}-` storage noise.
    let trash_names = if allow_trash && rel == TRASH_API_ALIAS {
        trash_top_level_names(conn, drive_id)
    } else {
        std::collections::HashMap::new()
    };
    Ok(ZipPlan {
        folder,
        root,
        rel,
        archive_root,
        trash_names,
        skip_hidden: false,
    })
}

/// Walk and compress a planned folder. Touches the drive only.
pub fn write_zip_from_plan(
    plan: ZipPlan,
    writer: impl std::io::Write + std::io::Seek,
    mut include_rel: impl FnMut(&str) -> bool,
) -> Result<usize, FilesError> {
    use std::io::{Read, Write};
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    let ZipPlan {
        folder,
        root,
        rel,
        archive_root,
        trash_names,
        skip_hidden,
    } = plan;
    let rel = rel.as_str();
    let mut zip = ZipWriter::new(writer);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut file_count = 0usize;
    // (absolute dir, path inside zip, drive-relative dir)
    let mut stack = vec![(folder, archive_root.clone(), normalize_zip_rel(rel))];

    zip.add_directory(format!("{archive_root}/"), options)
        .map_err(|e| FilesError::Io(std::io::Error::other(e)))?;

    while let Some((abs_dir, zip_prefix, drive_rel)) = stack.pop() {
        let read = std::fs::read_dir(&abs_dir).map_err(FilesError::Io)?;
        let private = crate::private::children_of(&root, &real_rel(&root, &drive_rel));
        for entry in read {
            let entry = entry.map_err(FilesError::Io)?;
            let file_name = entry.file_name();
            let Some(disk) = file_name.to_str() else {
                continue;
            };
            let item = private.get(disk);
            if item.is_none()
                && (is_internal_temp(disk)
                    || (skip_hidden && luna_core::scan::is_hidden_name(disk)))
            {
                continue;
            }
            let name = item.map_or(disk, |i| i.name());
            let child_rel = if drive_rel.is_empty() {
                name.to_string()
            } else {
                format!("{drive_rel}/{name}")
            };
            if !include_rel(&child_rel) {
                continue;
            }
            let meta = entry.metadata().map_err(FilesError::Io)?;
            if meta.file_type().is_symlink() {
                continue;
            }
            let zip_name = trash_names.get(name).map(String::as_str).unwrap_or(name);
            let zip_path = format!("{zip_prefix}/{zip_name}");
            if meta.is_dir() {
                zip.add_directory(format!("{zip_path}/"), options)
                    .map_err(|e| FilesError::Io(std::io::Error::other(e)))?;
                stack.push((entry.path(), zip_path, child_rel));
                continue;
            }
            if !meta.is_file() {
                continue;
            }
            if file_count >= ZIP_MAX_FILES {
                return Err(FilesError::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "folder too large to download as a zip",
                )));
            }
            zip.start_file(&zip_path, options)
                .map_err(|e| FilesError::Io(std::io::Error::other(e)))?;
            let mut input = std::fs::File::open(entry.path()).map_err(FilesError::Io)?;
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                let n = input.read(&mut buf).map_err(FilesError::Io)?;
                if n == 0 {
                    break;
                }
                zip.write_all(&buf[..n]).map_err(FilesError::Io)?;
            }
            file_count += 1;
        }
    }

    zip.finish()
        .map_err(|e| FilesError::Io(std::io::Error::other(e)))?;
    Ok(file_count)
}

/// Destination directory for a new file.
pub fn dest_dir(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<PathBuf, FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let rel = real_rel(&root, &canonical_rel(rel)?).into_owned();
    if is_internal_temp(&rel) || rel_resolves_to_internal_temp(&root, &rel) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "not found",
        )));
    }
    let dir = resolve_child(&root, rel.as_ref())?;
    if !dir.is_dir() {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotADirectory,
            "not a directory",
        )));
    }
    Ok(dir)
}

/// Destination directory for a new file, creating missing folders along the
/// way. Uploads arrive holding the sender's folder layout (a folder dropped on
/// the web UI, a backup/sync subfolder from the desktop app) — refusing to
/// create the intermediate folders drops those files outright.
///
/// Each path prefix is re-resolved through `resolve_for_create_nofollow`
/// immediately before it is created, so a symlink planted between steps can
/// never steer creation outside the drive root.
pub fn dest_dir_create(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<PathBuf, FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let rel = real_rel(&root, &canonical_rel(rel)?).into_owned();
    if is_internal_temp(&rel) || rel_resolves_to_internal_temp(&root, &rel) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "not found",
        )));
    }
    match resolve_child(&root, rel.as_ref()) {
        Ok(dir) => {
            if !dir.is_dir() {
                return Err(FilesError::Io(std::io::Error::new(
                    std::io::ErrorKind::NotADirectory,
                    "not a directory",
                )));
            }
            Ok(dir)
        }
        Err(luna_core::path::PathError::NotFound(_)) => ensure_dir(&root, rel.as_ref()),
        // A file sits where a folder should be: canonicalize reports ENOTDIR.
        // ensure_dir's per-prefix walk turns it into a clean NotADirectory.
        Err(luna_core::path::PathError::Io(e)) if e.kind() == std::io::ErrorKind::NotADirectory => {
            ensure_dir(&root, rel.as_ref())
        }
        Err(e) => Err(FilesError::Path(e)),
    }
}

/// Create every missing component of `rel` under `root`, component by
/// component. The lexical `..`/absolute checks happened in `resolve_child`
/// before we got here (it rejects those instead of returning NotFound).
fn ensure_dir(root: &Path, rel: &str) -> Result<PathBuf, FilesError> {
    let mut prefix = String::new();
    for part in rel.split('/').filter(|s| !s.is_empty()) {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(part);
        let p = luna_core::path::resolve_for_create_nofollow(root, &prefix)
            .map_err(FilesError::Path)?;
        match std::fs::symlink_metadata(&p) {
            Ok(m) if m.is_dir() && !m.file_type().is_symlink() => {}
            Ok(_) => {
                return Err(FilesError::Io(std::io::Error::new(
                    std::io::ErrorKind::NotADirectory,
                    "not a directory",
                )));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                match std::fs::create_dir(&p) {
                    Ok(()) => {}
                    // A concurrent upload created it first — fine, as long as
                    // what exists now is a real directory.
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(e) => return Err(FilesError::Io(e)),
                }
                // Re-check after create: a swapped-in symlink between the
                // resolve and the mkdir must not hand the caller a path that
                // left the drive.
                match std::fs::symlink_metadata(&p) {
                    Ok(m) if m.is_dir() && !m.file_type().is_symlink() => {}
                    _ => {
                        return Err(FilesError::Io(std::io::Error::new(
                            std::io::ErrorKind::NotADirectory,
                            "not a directory",
                        )));
                    }
                }
            }
            Err(e) => return Err(FilesError::Io(e)),
        }
    }
    // Final whole-path check before the caller writes into the result: if any
    // component was swapped for a symlink during the walk, canonicalizing the
    // full path lands outside the drive root and we refuse it.
    resolve_child(root, rel).map_err(FilesError::Path)
}

/// MIME types safe to render inline at the Luna origin. Everything else is
/// forced to download so a crafted HTML/SVG/PDF/JS file sitting on a drive can
/// never execute as a Luna page (stored XSS). `nosniff` must also be set on
/// the response for this to hold.
pub fn inline_safe(mime: &str) -> bool {
    let t = mime.to_ascii_lowercase();
    (t.starts_with("image/") && t != "image/svg+xml")
        || t.starts_with("video/")
        || t.starts_with("audio/")
        || t.starts_with("font/")
        || t == "text/plain"
        || t == "text/csv"
}

/// Names Luna owns on a drive plus in-flight temp files. Never list, index,
/// or download them — they are bookkeeping or incomplete bytes, not user
/// files. The check works on basenames and whole rel paths: any `.luna-<uuid>`
/// namespaced segment (marker, trash, thumbs, protected copies, upload temps)
/// marks the path as Luna's.
pub fn is_internal_temp(name: &str) -> bool {
    let base = name.rsplit('/').next().unwrap_or(name);
    name.split('/')
        .any(crate::drives::layout::Layout::is_luna_name)
        || (base.starts_with('.') && base.ends_with(".part"))
}

/// [`is_internal_temp`] for an absolute on-disk path: a private item's
/// `.luna-<uuid>-<id>` segment is the item itself, not Luna bookkeeping.
pub fn is_internal_abs(path: &str) -> bool {
    path.split('/').any(|seg| {
        crate::drives::layout::Layout::is_luna_name(seg)
            && !crate::private::is_private_disk_name(seg)
    }) || path
        .rsplit('/')
        .next()
        .is_some_and(|base| base.starts_with('.') && base.ends_with(".part"))
}

/// Translate the `.luna-trash/...` API alias into this drive's real
/// `{prefix}-trash/...` path. Non-alias paths pass through unchanged.
pub(crate) fn real_rel<'a>(root: &Path, rel: &'a str) -> std::borrow::Cow<'a, str> {
    match rel.strip_prefix(TRASH_API_ALIAS) {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => {
            match crate::drives::layout::Layout::detect(root) {
                Some(l) => std::borrow::Cow::Owned(format!("{}{}", l.trash_name(), rest)),
                None => std::borrow::Cow::Borrowed(rel),
            }
        }
        _ => std::borrow::Cow::Borrowed(rel),
    }
}

/// Resolve `rel` segment by segment against the entries actually on disk,
/// translating private disk names back to the real names private rows
/// store. Returns the absolute disk path and the logical (real-name) path
/// with its stored spelling. An exact spelling always wins. A
/// case-insensitive match is only used on a case-insensitive drive, where
/// the two spellings cannot be different entries: a differently capitalized
/// request must still find the one entry it names there, and grants,
/// private rows and trash provenance are all keyed on the stored spelling,
/// not the request's. On a case-sensitive drive `File.txt` and `file.txt`
/// are two entries, so taking the first case-insensitive match could hand
/// back the wrong twin -- the caller would authorize one entry and mutate
/// the other. `None` when any segment is not found or is a symlink.
fn actual_path_parts(root: &Path, rel: &str) -> Option<(PathBuf, String)> {
    let canon_root = root.canonicalize().ok()?;
    let rel = canonical_rel(rel).ok()?;
    if rel.is_empty() {
        return Some((canon_root, String::new()));
    }
    let case_insensitive = fsrules::rules_at(root).case_insensitive;
    let mut disk = canon_root;
    let mut logical = String::new();
    for seg in rel.split('/') {
        let children = crate::private::children_of(root, &logical);
        let mut exact: Option<(PathBuf, String)> = None;
        let mut insensitive: Option<(PathBuf, String)> = None;
        for entry in std::fs::read_dir(&disk).ok()? {
            let entry = entry.ok()?;
            let name = entry.file_name();
            let Some(name_s) = name.to_str() else {
                continue;
            };
            let shown = children
                .get(name_s)
                .map(|item| item.name().to_string())
                .unwrap_or_else(|| name_s.to_string());
            if shown == seg {
                exact = Some((entry.path(), shown));
                break;
            }
            if insensitive.is_none() && shown.eq_ignore_ascii_case(seg) {
                insensitive = Some((entry.path(), shown));
            }
        }
        let (path, shown) = exact.or(if case_insensitive { insensitive } else { None })?;
        if std::fs::symlink_metadata(&path)
            .ok()?
            .file_type()
            .is_symlink()
        {
            return None;
        }
        disk = path;
        logical = if logical.is_empty() {
            shown
        } else {
            format!("{logical}/{shown}")
        };
    }
    Some((disk, logical))
}

/// The logical path `rel` names, spelled the way it is stored: private rows,
/// access subjects and trash provenance all key on this form, so a request
/// that differs only in capitals must be translated back before any of them
/// is updated or revoked. `None` when the entry is not there.
pub(crate) fn actual_logical_rel(root: &Path, rel: &str) -> Option<String> {
    actual_path_parts(root, rel).map(|(_, logical)| logical)
}

/// The on-disk path of the entry `rel` names, with every segment spelled as
/// it sits in its folder (private ancestors under their `.luna-` disk
/// names). `None` when the entry is not there or a segment is a symlink.
pub(crate) fn actual_disk_path(root: &Path, rel: &str) -> Option<PathBuf> {
    actual_path_parts(root, rel).map(|(disk, _)| disk)
}

/// Whether `name` has the shape of a generated VFAT 8.3 short name:
/// an uppercase stem of at most eight characters ending in `~` and
/// digits, with an uppercase extension of at most three. A stored
/// long name can also fit that shape only when it is its own short
/// name, in which case no second same-identity spelling stands
/// beside it for [`stored_disk_path_for_validated`] to prefer.
fn is_generated_short_name(name: &str) -> bool {
    let (stem, ext) = match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && (1..=3).contains(&ext.len()) => (stem, ext),
        _ => (name, ""),
    };
    if stem.is_empty() || stem.len() > 8 {
        return false;
    }
    let short_char =
        |b: u8| b.is_ascii_uppercase() || b.is_ascii_digit() || matches!(b, b'~' | b'_' | b'-');
    if !stem.bytes().all(short_char) {
        return false;
    }
    if !ext.bytes().all(|b| short_char(b) && b != b'~') {
        return false;
    }
    let Some(tilde) = stem.rfind('~') else {
        return false;
    };
    let digits = &stem[tilde + 1..];
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

/// The stored path of the entry at the already-validated `validated`
/// path under `root`, found by identity component by component: from
/// the canonical drive root, each component of the validated path
/// relative to the root is looked up in the current directory's
/// listing by `symlink_metadata` identity (the candidate is the
/// current directory joined with the component; the kernel resolves
/// an alias spelling to the entry, and the listing entry with the
/// matching identity carries the stored name). Canonicalizing only
/// the parent is not enough: on Linux it can preserve a
/// kernel-accepted alias spelling (such as a VFAT short name) in an
/// ancestor. An exact listing name always wins: on a hard-link-capable
/// drive several names can share the candidate identity, and taking
/// the first of them could resolve one sibling to another. Another
/// name is accepted only when it is the single listing entry with
/// that identity (an unambiguous kernel alias); an ambiguous alias
/// gives `None`, as does any other failed step (callers keep their
/// fallbacks). On a filesystem that exposes generated short names
/// the exact-wins rule has one exception: a generated short spelling
/// beside exactly one long same-identity spelling resolves to the
/// long spelling, because the short spelling is never the stored
/// name there -- resolving a share created through the short name
/// to the short spelling would strand its grant when the entry is
/// later renamed through the stored long name. A symlink component
/// before the leaf whose target sits
/// in the same listing under its stored name resolves to that stored
/// name; the final component is never followed.
pub(crate) fn stored_disk_path_for_validated(root: &Path, validated: &Path) -> Option<PathBuf> {
    let canon_root = root.canonicalize().ok()?;
    let relative = validated
        .strip_prefix(&canon_root)
        .or_else(|_| validated.strip_prefix(root))
        .ok()?
        .to_path_buf();
    let components: Vec<_> = relative.components().collect();
    let short_alias_fs = exposes_short_name_aliases(&fsrules::rules_at(root));
    let mut current = canon_root;
    for (index, component) in components.iter().enumerate() {
        let std::path::Component::Normal(name) = component else {
            return None;
        };
        let candidate = current.join(name);
        let expected = entry_identity(&std::fs::symlink_metadata(&candidate).ok()?);
        let mut exact: Option<PathBuf> = None;
        let mut alias_matches: Vec<PathBuf> = Vec::new();
        for entry in std::fs::read_dir(&current).ok()? {
            let entry = entry.ok()?;
            let meta = std::fs::symlink_metadata(entry.path()).ok()?;
            if entry_identity(&meta) != expected {
                continue;
            }
            if entry.file_name().as_os_str() == *name {
                exact = Some(entry.path());
            } else {
                alias_matches.push(entry.path());
            }
        }
        let mut stored = match exact {
            Some(exact) => exact,
            None if alias_matches.len() == 1 => alias_matches[0].clone(),
            None => return None,
        };
        if short_alias_fs
            && stored
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(is_generated_short_name)
        {
            let mut long_matches = alias_matches.iter().filter(|path| {
                !path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(is_generated_short_name)
            });
            if let (Some(candidate), None) = (long_matches.next(), long_matches.next()) {
                stored = candidate.clone();
            }
        }
        let is_leaf = index + 1 == components.len();
        if !is_leaf
            && std::fs::symlink_metadata(&stored).is_ok_and(|meta| meta.file_type().is_symlink())
            && let Ok(target_meta) = std::fs::metadata(&stored)
        {
            let target = entry_identity(&target_meta);
            let mut target_matches: Vec<PathBuf> = Vec::new();
            for entry in std::fs::read_dir(&current).ok()? {
                let entry = entry.ok()?;
                let meta = std::fs::symlink_metadata(entry.path()).ok()?;
                if !meta.file_type().is_symlink() && entry_identity(&meta) == target {
                    target_matches.push(entry.path());
                }
            }
            // Prefer the name the link itself points at, then a single
            // unambiguous match; several hard-linked names for the
            // target must not resolve to whichever listing comes first.
            let linked_leaf = std::fs::read_link(&stored)
                .ok()
                .and_then(|target_path| target_path.file_name().map(|leaf| leaf.to_os_string()));
            let by_linked_leaf = linked_leaf.as_ref().and_then(|leaf| {
                target_matches
                    .iter()
                    .find(|path| {
                        path.file_name()
                            .is_some_and(|name| name == leaf.as_os_str())
                    })
                    .cloned()
            });
            stored = by_linked_leaf
                .or(if target_matches.len() == 1 {
                    target_matches.into_iter().next()
                } else {
                    None
                })
                .unwrap_or(stored);
        }
        current = stored;
    }
    Some(current)
}

/// The logical path of a stored disk path under the drive root: each
/// disk segment is mapped back through the private item sitting at
/// that disk name in the logical parent so far, or kept as itself
/// when no private item owns it.
pub(crate) fn logical_rel_for_stored_disk(root: &Path, stored: &Path) -> Option<String> {
    let canon_root = root.canonicalize().ok()?;
    let stripped = stored.strip_prefix(&canon_root).ok()?;
    let mut logical = String::new();
    for component in stripped.components() {
        let std::path::Component::Normal(name) = component else {
            return None;
        };
        let disk_name = name.to_str()?;
        let shown = crate::private::children_of(root, &logical)
            .get(disk_name)
            .map(|item| item.name().to_string())
            .unwrap_or_else(|| disk_name.to_string());
        if logical.is_empty() {
            logical = shown;
        } else {
            logical = format!("{logical}/{shown}");
        }
    }
    Some(logical)
}

/// The stored logical path `rel` names: `rel` is resolved without
/// following symlinks, the stored disk entry is found by identity
/// (so a kernel alias such as a VFAT short name in an ancestor
/// resolves to the stored spelling), and the stored disk path is
/// translated segment by segment back to logical names. `None` when
/// any step fails.
pub(crate) fn resolve_stored_logical(root: &Path, rel: &str) -> Option<String> {
    let validated = resolve_child_nofollow(root, rel).ok()?;
    let stored = stored_disk_path_for_validated(root, &validated)?;
    logical_rel_for_stored_disk(root, &stored)
}

/// The stored logical path `rel` names when it is followed to its
/// canonical entry: the canonical path is found by identity segment
/// by segment, so an alias component settled by following a link
/// still yields the stored spelling. `None` when any step fails.
/// This is only a fallback for callers that must confirm a prefix
/// belongs to a known entry (such as grant capture, where a missing
/// descendant keeps the no-follow resolver from answering at all);
/// it never widens a jail, because the canonical path comes from
/// [`resolve_child`] and stays inside the root.
pub(crate) fn resolve_stored_logical_following(root: &Path, rel: &str) -> Option<String> {
    let validated = resolve_child(root, rel).ok()?;
    let stored = stored_disk_path_for_validated(root, &validated)?;
    logical_rel_for_stored_disk(root, &stored)
}

/// The logical path a create or rename to `rel` will occupy: the parent's
/// stored spelling (resolved segment by segment as in
/// [`actual_logical_rel`]) plus the requested leaf name. Falls back to
/// `rel` itself when the parent cannot be resolved that way.
pub(crate) fn actual_logical_dest(root: &Path, rel: &str) -> String {
    let Ok(rel) = canonical_rel(rel) else {
        return rel.to_string();
    };
    let (parent, leaf) = match rel.rsplit_once('/') {
        Some((parent, leaf)) => (parent, leaf),
        None => ("", rel.as_str()),
    };
    let parent_logical = if parent.is_empty() {
        String::new()
    } else {
        actual_logical_rel(root, parent).unwrap_or_else(|| parent.to_string())
    };
    if parent_logical.is_empty() {
        leaf.to_string()
    } else {
        format!("{parent_logical}/{leaf}")
    }
}

/// Whether one stored segment is Luna's own bookkeeping: a `.luna-` name or
/// a `.part` temp ([`is_internal_temp`]), or the Trash API alias segment,
/// which names the trash dir without carrying a Luna namespace name.
fn internal_segment(seg: &str) -> bool {
    is_internal_temp(seg) || seg == TRASH_API_ALIAS
}

/// Whether `rel` reaches a reserved entry through path resolution, not
/// just by its requested spelling. On a case-insensitive drive a
/// differently-cased request resolves to the stored entry, and on VFAT a
/// long reserved name also answers to its generated 8.3 short name -- a
/// spelling no directory listing shows. Either way the alias names the
/// reserved entry, so checks that only read the requested spelling (as
/// [`is_internal_temp`] does) would wave it through. Every segment prefix
/// is resolved, so creating under an aliased reserved folder is refused
/// too. On a case-sensitive drive no spelling but the stored one
/// resolves, and the requested-name check is the whole answer.
pub(crate) fn rel_resolves_to_internal_temp(root: &Path, rel: &str) -> bool {
    let rel = rel.trim_matches('/');
    if rel.is_empty() {
        return false;
    }
    if rel.split('/').any(internal_segment) {
        return true;
    }
    if !fsrules::rules_at(root).case_insensitive {
        return false;
    }
    let segments: Vec<&str> = rel.split('/').collect();
    for end in 1..=segments.len() {
        let prefix = segments[..end].join("/");
        if let Some(stored) = actual_logical_rel(root, &prefix)
            && stored.split('/').any(internal_segment)
        {
            return true;
        }
        if kernel_path_has_internal_segment(root, &prefix) {
            return true;
        }
    }
    actual_logical_dest(root, rel)
        .split('/')
        .any(internal_segment)
}

/// Whether the entry the kernel resolves `rel` to carries a reserved
/// stored name, found by identity rather than by spelling: each
/// component of the kernel-resolved path is matched back to every name
/// in its parent listing that shares the component's identity, and any
/// reserved name among them counts. Several names can share one entry,
/// and passing an alias because one of its names is harmless would
/// reopen the hole this closes. Private disk names are translated to
/// their logical names first, so a private item's own name never counts
/// against it.
fn kernel_path_has_internal_segment(root: &Path, rel: &str) -> bool {
    let Ok(canon_root) = root.canonicalize() else {
        return false;
    };
    let Ok(disk) = resolve_child_nofollow(root, rel) else {
        return false;
    };
    let Ok(stripped) = disk.strip_prefix(&canon_root) else {
        return false;
    };
    let mut parent_disk = canon_root;
    let mut logical = String::new();
    for component in stripped.components() {
        let std::path::Component::Normal(name) = component else {
            return false;
        };
        let seg_disk = parent_disk.join(name);
        let Ok(meta) = std::fs::symlink_metadata(&seg_disk) else {
            return false;
        };
        if meta.file_type().is_symlink() {
            return false;
        }
        let identity = entry_identity(&meta);
        let children = crate::private::children_of(root, &logical);
        let requested = name.to_str().unwrap_or("");
        let mut logical_seg: Option<String> = None;
        let mut found = false;
        let Ok(entries) = std::fs::read_dir(&parent_disk) else {
            return false;
        };
        for entry in entries.flatten() {
            let Ok(entry_meta) = std::fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if entry_identity(&entry_meta) != identity {
                continue;
            }
            found = true;
            let name_os = entry.file_name();
            let Some(disk_name) = name_os.to_str() else {
                continue;
            };
            let shown = children
                .get(disk_name)
                .map(|item| item.name().to_string())
                .unwrap_or_else(|| disk_name.to_string());
            if internal_segment(&shown) {
                return true;
            }
            if disk_name == requested || logical_seg.is_none() {
                logical_seg = Some(shown);
            }
        }
        if !found {
            return false;
        }
        let seg = logical_seg.unwrap_or_default();
        if logical.is_empty() {
            logical = seg;
        } else {
            logical = format!("{logical}/{seg}");
        }
        parent_disk = seg_disk;
    }
    false
}

/// Is `rel` the drive's `{prefix}-trash` dir or a path inside it? Operates on
/// real (post-translation) paths.
pub(crate) fn is_trash_rel(rel: &str) -> bool {
    let first = rel.split('/').next().unwrap_or("");
    luna_core::marker::extract_prefix(first).is_some_and(|p| first == format!("{p}-trash"))
}

/// Is `rel` the trash ROOT itself — the `{prefix}-trash` dir with no entry
/// beneath it? Operates on real (post-translation) paths, so a resolved
/// `.luna-trash` alias root lands here too.
pub(crate) fn is_trash_root(rel: &str) -> bool {
    let trimmed = rel.trim_matches('/');
    is_trash_rel(trimmed) && !trimmed.contains('/')
}

/// Conservative Content-Disposition filename: no quotes, slashes, or control
/// characters, so a crafted name cannot split the header.
pub fn content_disposition_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|c| !c.is_control() && *c != '"' && *c != '\\' && *c != '/' && *c != ':')
        .take(180)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "download".into()
    } else {
        trimmed.to_string()
    }
}

/// Sanitize a client-provided file name to a bare, non-empty basename.
pub fn safe_name(name: &str) -> Result<String, FilesError> {
    if name.contains(['/', '\\', '\0']) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "invalid file name",
        )));
    }
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." || trimmed.len() > 255 {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "invalid file name",
        )));
    }
    // Names inside the `.luna-<uuid>` namespace are Luna's bookkeeping —
    // creating one would make an invisible file. `.luna-trash` is the API
    // alias for the real trash dir; a literal folder by that name would be
    // shadowed by the alias and unreachable.
    if crate::drives::layout::Layout::is_luna_name(trimmed) || trimmed == TRASH_API_ALIAS {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "that name is reserved for Luna",
        )));
    }
    Ok(trimmed.to_string())
}

/// The one spelling every drive-relative path is reduced to: empty and `.`
/// segments fold away (so `a//b`, `a/./b`, `/a/b/` are all `a/b`), while
/// `..` and `\` are refused outright rather than reinterpreted. Grants,
/// private rows, capability checks and the path jail must all answer on
/// this same form — a path that only reaches a file un-normalized is a
/// path checked under one spelling and opened under another.
pub fn canonical_rel(rel: &str) -> Result<String, FilesError> {
    if rel.contains('\\') {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "invalid path",
        )));
    }
    let mut out: Vec<&str> = Vec::new();
    for seg in rel.trim().trim_matches('/').split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                return Err(FilesError::Path(luna_core::path::PathError::Escape));
            }
            s => out.push(s),
        }
    }
    Ok(out.join("/"))
}

/// Atomically install `temp` as `dest`.
///
/// When `overwrite` is false, the install must fail if `dest` already exists.
/// Prefer `renameat2(RENAME_NOREPLACE)` (atomic, works on ext4 and on
/// FAT/exFAT same-folder). Fall back to hard link, then to a checked rename,
/// because some USB/FUSE mounts reject `link(2)` with EPERM.
pub fn install_temp(temp: &Path, dest: &Path, overwrite: bool) -> Result<(), FilesError> {
    if overwrite {
        if crate::private::sibling_clash(dest) {
            return Err(already_exists());
        }
        std::fs::rename(temp, dest).map_err(FilesError::Io)?;
    } else {
        install_no_overwrite(temp, dest)?;
    }
    // Persist the directory entry so the rename/link survives power loss.
    if let Some(parent) = dest.parent()
        && let Ok(dir) = std::fs::File::open(parent)
    {
        let _ = dir.sync_all();
    }
    Ok(())
}

fn install_no_overwrite(temp: &Path, dest: &Path) -> Result<(), FilesError> {
    match rename_noreplace(temp, dest) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(FilesError::Io(e)),
        Err(e) if noreplace_unavailable(&e) => match std::fs::hard_link(temp, dest) {
            Ok(()) => std::fs::remove_file(temp).map_err(FilesError::Io),
            Err(e2) if e2.kind() == std::io::ErrorKind::AlreadyExists => Err(FilesError::Io(e2)),
            Err(e2) if hard_link_unsupported(&e2) => install_by_exclusive_rename(temp, dest),
            Err(e2) => Err(FilesError::Io(e2)),
        },
        Err(e) => Err(FilesError::Io(e)),
    }
}

/// Try an atomic same-filesystem move that never overwrites `to`.
///
/// Returns `Ok(true)` when the rename succeeded. Returns `Ok(false)` when the
/// kernel reports a cross-device move (EXDEV) so the caller can fall back to
/// copy-then-trash. Other failures stay as errors (conflict, I/O, etc.).
pub fn try_rename_move(from: &Path, to: &Path) -> Result<bool, FilesError> {
    match rename_noreplace(from, to) {
        Ok(()) => {
            if let Some(parent) = to.parent()
                && let Ok(dir) = std::fs::File::open(parent)
            {
                let _ = dir.sync_all();
            }
            if let Some(parent) = from.parent()
                && let Ok(dir) = std::fs::File::open(parent)
            {
                let _ = dir.sync_all();
            }
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(FilesError::Io(e)),
        Err(e) if is_cross_device(&e) => Ok(false),
        // Some USB/FUSE mounts reject renameat2(RENAME_NOREPLACE). Plain
        // rename(2) still works for a real same-filesystem move when the
        // destination does not exist (prepare already refused conflicts).
        Err(e) if noreplace_unavailable(&e) => match to.symlink_metadata() {
            Ok(_) => Err(FilesError::Io(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "destination exists",
            ))),
            Err(e2) if e2.kind() == std::io::ErrorKind::NotFound => {
                match std::fs::rename(from, to) {
                    Ok(()) => {
                        if let Some(parent) = to.parent()
                            && let Ok(dir) = std::fs::File::open(parent)
                        {
                            let _ = dir.sync_all();
                        }
                        Ok(true)
                    }
                    Err(e3) if is_cross_device(&e3) => Ok(false),
                    Err(e3) => Err(FilesError::Io(e3)),
                }
            }
            Err(e2) => Err(FilesError::Io(e2)),
        },
        Err(e) => Err(FilesError::Io(e)),
    }
}

fn is_cross_device(err: &std::io::Error) -> bool {
    matches!(err.kind(), std::io::ErrorKind::CrossesDevices)
        || matches!(err.raw_os_error(), Some(libc::EXDEV))
}

pub(crate) fn rename_noreplace(from: &Path, to: &Path) -> std::io::Result<()> {
    if crate::private::sibling_clash(to) {
        return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists));
    }
    #[cfg(test)]
    if test_noreplace_unavailable(from, to) {
        return Err(std::io::Error::from(std::io::ErrorKind::Unsupported));
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        let from_c = std::ffi::CString::new(from.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "path"))?;
        let to_c = std::ffi::CString::new(to.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "path"))?;
        // musl 1.2.x has SYS_renameat2 but no renameat2() wrapper, so the
        // ISO's musl lunad must call the syscall. glibc has both; syscall
        // works on either.
        // SAFETY: both paths are NUL-terminated CStrings; AT_FDCWD is a valid dirfd.
        let rc = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD,
                from_c.as_ptr(),
                libc::AT_FDCWD,
                to_c.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let from_c = std::ffi::CString::new(from.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "path"))?;
        let to_c = std::ffi::CString::new(to.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "path"))?;
        // renamex_np(RENAME_EXCL) is macOS's atomic no-replace rename —
        // EEXIST when `to` is taken, same contract as RENAME_NOREPLACE.
        // SAFETY: both paths are NUL-terminated CStrings.
        let rc = unsafe { libc::renamex_np(from_c.as_ptr(), to_c.as_ptr(), libc::RENAME_EXCL) };
        if rc == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (from, to);
        Err(std::io::Error::from_raw_os_error(38))
    }
}

fn noreplace_unavailable(err: &std::io::Error) -> bool {
    matches!(err.kind(), std::io::ErrorKind::Unsupported)
        || matches!(err.raw_os_error(), Some(22 | 38 | 45 | 95))
}

/// `link(2)` is not supported on FAT, exFAT, NTFS-3G, and some FUSE mounts.
/// Linux reports EPERM (os error 1) or EOPNOTSUPP; others use ENOSYS / EXDEV.
fn hard_link_unsupported(err: &std::io::Error) -> bool {
    if matches!(
        err.kind(),
        std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::Unsupported
    ) {
        return true;
    }
    matches!(err.raw_os_error(), Some(1 | 18 | 38 | 45 | 95))
}

/// Same-directory rename when hard links are unavailable. `rename(2)` replaces
/// an existing dest, so refuse if the name is already there.
fn install_by_exclusive_rename(temp: &Path, dest: &Path) -> Result<(), FilesError> {
    match dest.symlink_metadata() {
        Ok(_) => Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "destination exists",
        ))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std::fs::rename(temp, dest).map_err(FilesError::Io)
        }
        Err(e) => Err(FilesError::Io(e)),
    }
}

/// [`rename_noreplace`] with the checked plain rename some mounts need when
/// they refuse `RENAME_NOREPLACE` outright. The plain rename replaces an
/// existing destination, so it runs only after the destination was seen
/// free: the same never-overwrites contract, without the atomicity the
/// mount will not give. Used in both directions of a rename and its
/// rollback, so a document that landed through the fallback can also come
/// back through it.
pub(crate) fn rename_noreplace_with_checked_fallback(
    from: &Path,
    to: &Path,
) -> std::io::Result<()> {
    match rename_noreplace(from, to) {
        Ok(()) => Ok(()),
        Err(e) if noreplace_unavailable(&e) => match to.symlink_metadata() {
            Ok(_) => Err(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "destination exists",
            )),
            Err(e2) if e2.kind() == std::io::ErrorKind::NotFound => std::fs::rename(from, to),
            Err(e2) => Err(e2),
        },
        Err(e) => Err(e),
    }
}

/// The parent identity and actual entry name of one directory entry, for
/// comparing two spellings of it. The parent is canonicalized (which
/// resolves directory aliases above the leaf, without following a
/// symlink at the leaf) and compared by device and inode, because a
/// canonicalized spelling can keep the requested capitals on Linux: two
/// spellings of one parent on a case-insensitive drive can canonicalize
/// to different strings for the same folder. The entry name is read back
/// from that parent's listing, so it is the name the drive actually
/// stores, never the requested capitals and never a symlink target's
/// name (canonicalizing the entry itself would follow a final symlink
/// and equate hard links to one target). A folded listing match counts
/// only when that listing entry's own `symlink_metadata` identity is
/// the identity of the entry `path` names; on a case-sensitive drive a
/// differently capitalized neighbour folds equal but is a different
/// entry. The fold is the drive fold (`fsrules::simple_case_fold`, the
/// same fold MOVE compares endpoints with), not plain lowercase: plain
/// lowercase keeps the Greek sigma variants apart, so a sigma-only
/// form rename would not recognize its own answers database under the
/// new spelling and would treat it as an occupied destination. When
/// no name folds to the requested leaf but exactly one listing entry
/// carries the requested entry's identity, that entry is the stored
/// name (a kernel alias such as a VFAT short name); several such
/// entries (hard links under distinct names) give no key.
fn directory_entry_key(path: &Path) -> Option<((u64, u64), std::ffi::OsString)> {
    let parent = path.parent()?;
    let leaf = path.file_name()?;
    let parent = if parent.as_os_str().is_empty() {
        Path::new(".")
    } else {
        parent
    };
    let resolved_parent = std::fs::canonicalize(parent).ok()?;
    let parent_identity = entry_identity(&std::fs::symlink_metadata(&resolved_parent).ok()?);
    let path_identity = path
        .symlink_metadata()
        .ok()
        .map(|meta| entry_identity(&meta));
    let wanted_folded = fsrules::simple_case_fold(&leaf.to_string_lossy());
    let mut folded: Vec<std::ffi::OsString> = Vec::new();
    let mut identity_matches: Vec<std::ffi::OsString> = Vec::new();
    for entry in std::fs::read_dir(&resolved_parent).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name();
        if name == leaf {
            return Some((parent_identity, name));
        }
        let Some(path_identity) = path_identity else {
            continue;
        };
        let candidate_identity = entry
            .path()
            .symlink_metadata()
            .ok()
            .map(|meta| entry_identity(&meta));
        if candidate_identity != Some(path_identity) {
            continue;
        }
        identity_matches.push(name.clone());
        if fsrules::simple_case_fold(&name.to_string_lossy()) == wanted_folded {
            folded.push(name);
        }
    }
    if folded.len() == 1 {
        return folded
            .into_iter()
            .next()
            .map(|name| (parent_identity, name));
    }
    if identity_matches.len() == 1 {
        return identity_matches
            .into_iter()
            .next()
            .map(|name| (parent_identity, name));
    }
    None
}

/// Whether two spellings name the same directory entry: the same device
/// and inode, in the same parent, under the same actual entry name.
/// Device and inode alone would also match two distinct hard links to
/// one file (or to one symlink), which are different directory entries
/// under different names. Treating those as one entry would skip a
/// companion conflict check at the destination and leave the source
/// companion behind for a later file at the old name to inherit. A
/// missing spelling names nothing, so a present path beside an absent
/// case-variant is never the same entry. On a case-insensitive drive
/// both spellings resolve to the one entry, read back from its parent
/// under its one stored name, and this holds whatever capitals either
/// spelling used; on a case-sensitive drive distinct entries never
/// match, and neither do hard links under distinct names.
pub(crate) fn same_directory_entry(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    let (Ok(left), Ok(right)) = (a.symlink_metadata(), b.symlink_metadata()) else {
        return false;
    };
    if entry_identity(&left) != entry_identity(&right) {
        return false;
    }
    match (directory_entry_key(a), directory_entry_key(b)) {
        (Some(left), Some(right)) => left == right,
        _ => false,
    }
}

#[cfg(test)]
mod same_directory_entry_tests {
    use super::*;

    #[test]
    fn hard_links_to_a_symlink_target_are_distinct_entries() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target.txt");
        std::fs::write(&target, b"x").unwrap();
        let link = dir.path().join("link.txt");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let alias = dir.path().join("alias.txt");
        std::fs::hard_link(&link, &alias).unwrap();
        // One inode (the link's, or its target's where resolving the
        // link when hard-linking follows it), but two directory
        // entries under two names in one parent: never the same entry.
        assert!(!same_directory_entry(&link, &alias));
        assert!(same_directory_entry(&link, &dir.path().join("./link.txt")));
    }

    #[test]
    fn hard_links_under_distinct_names_are_distinct_entries() {
        let dir = tempfile::tempdir().unwrap();
        let stored = dir.path().join("stored.txt");
        std::fs::write(&stored, b"x").unwrap();
        let link = dir.path().join("linked.txt");
        std::fs::hard_link(&stored, &link).unwrap();
        assert!(!same_directory_entry(&stored, &link));
    }

    #[test]
    fn case_variant_spelling_counts_only_when_it_resolves() {
        let dir = tempfile::tempdir().unwrap();
        let stored = dir.path().join("Answers.sqlite");
        std::fs::write(&stored, b"x").unwrap();
        let variant = dir.path().join("answers.sqlite");
        if variant.symlink_metadata().is_ok() {
            // Case-insensitive drive: both spellings name the one
            // stored entry, under its one actual name.
            assert!(same_directory_entry(&stored, &variant));
        } else {
            // Case-sensitive drive: the variant names nothing here.
            assert!(!same_directory_entry(&stored, &variant));
        }
        assert!(!same_directory_entry(
            &stored,
            &dir.path().join("missing.sqlite")
        ));
    }

    #[test]
    fn sigma_variant_spelling_counts_only_when_it_resolves() {
        // The Greek sigma variants (U+03C3 and U+03C2, written here as
        // escapes) differ under plain lowercase but fold together
        // under the drive fold. A form renamed between the two
        // spellings must still recognize its own answers database
        // under the new spelling instead of treating it as occupied.
        let dir = tempfile::tempdir().unwrap();
        let stored = dir.path().join("\u{3c2}ecret-answers.sqlite");
        std::fs::write(&stored, b"x").unwrap();
        let variant = dir.path().join("\u{3c3}ecret-answers.sqlite");
        if variant.symlink_metadata().is_ok() {
            assert!(same_directory_entry(&stored, &variant));
        } else {
            assert!(!same_directory_entry(&stored, &variant));
        }
    }
}

#[cfg(test)]
mod stored_disk_path_tests {
    use super::*;

    #[test]
    fn stored_disk_path_prefers_the_exact_hard_link_name() {
        // Two hard links share one inode. Resolving either name must
        // return that exact name, never whichever sibling the
        // directory listing happens to yield first, or a grant on
        // one sibling could be captured for a move of the other.
        let dir = tempfile::tempdir().unwrap();
        let stored = dir.path().join("stored.txt");
        std::fs::write(&stored, b"x").unwrap();
        let linked = dir.path().join("linked.txt");
        std::fs::hard_link(&stored, &linked).unwrap();
        let canon = dir.path().canonicalize().unwrap();
        assert_eq!(
            stored_disk_path_for_validated(dir.path(), &canon.join("stored.txt")),
            Some(canon.join("stored.txt"))
        );
        assert_eq!(
            stored_disk_path_for_validated(dir.path(), &canon.join("linked.txt")),
            Some(canon.join("linked.txt"))
        );
        assert_eq!(
            resolve_stored_logical(dir.path(), "stored.txt").as_deref(),
            Some("stored.txt")
        );
        assert_eq!(
            resolve_stored_logical(dir.path(), "linked.txt").as_deref(),
            Some("linked.txt")
        );
    }
}

/// Paths whose no-replace rename must report Unsupported in tests, as a
/// mount rejecting `RENAME_NOREPLACE` does. Either endpoint matching is
/// enough, so a forward rename and its rollback both take the fallback.
#[cfg(test)]
static TEST_NOREPLACE_UNAVAILABLE: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashSet<PathBuf>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashSet::new()));

#[cfg(test)]
pub struct NoreplaceUnavailableGuard(PathBuf);

#[cfg(test)]
impl Drop for NoreplaceUnavailableGuard {
    fn drop(&mut self) {
        if let Ok(mut paths) = TEST_NOREPLACE_UNAVAILABLE.lock() {
            paths.remove(&self.0);
        }
    }
}

#[cfg(test)]
pub fn fail_test_rename_noreplace(path: &Path) -> NoreplaceUnavailableGuard {
    let key = path.to_path_buf();
    TEST_NOREPLACE_UNAVAILABLE
        .lock()
        .unwrap()
        .insert(key.clone());
    NoreplaceUnavailableGuard(key)
}

#[cfg(test)]
fn test_noreplace_unavailable(from: &Path, to: &Path) -> bool {
    let paths = TEST_NOREPLACE_UNAVAILABLE.lock().unwrap();
    paths.contains(from) || paths.contains(to)
}

/// A numeric tag derived from the client's operation id. Trash entry names
/// start with numeric segments (`{nonce}-{tag}-{name}`) so the original name
/// stays readable; a receipt can derive its destination from the op id alone.
fn trash_op_tag(op_id: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    op_id.hash(&mut hash);
    hash.finish() % 1_000_000_000
}

fn trash_nonce() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// A fixed prefix for one operation id in tests. Collision regressions must
/// not depend on which wall-clock second they happen to run in: without this,
/// the "already taken" entry can land in a different second than the one the
/// DELETE later chooses and the collision silently disappears.
#[cfg(test)]
static TEST_TRASH_NONCES: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<String, u64>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

/// Pin the clock prefix for one test operation id. Other operations keep the
/// real clock, so tests running in parallel do not influence each other.
#[cfg(test)]
pub fn set_test_trash_nonce(op_id: &str, nonce: u64) {
    TEST_TRASH_NONCES
        .lock()
        .unwrap()
        .insert(op_id.to_string(), nonce);
}

#[cfg(test)]
pub fn clear_test_trash_nonce(op_id: &str) {
    TEST_TRASH_NONCES.lock().unwrap().remove(op_id);
}

/// Paths whose content read must fail in tests. A transient read error must
/// never collapse a regular file's identity to device/inode alone.
#[cfg(test)]
static TEST_FINGERPRINT_FAILURES: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashSet<std::path::PathBuf>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashSet::new()));

/// Guard returned by [`fail_test_fingerprint`]. Dropping it removes only the
/// path that test registered, so parallel tests cannot clear each other's hook.
#[cfg(test)]
pub struct FingerprintFailureGuard(std::path::PathBuf);

#[cfg(test)]
impl Drop for FingerprintFailureGuard {
    fn drop(&mut self) {
        if let Ok(mut paths) = TEST_FINGERPRINT_FAILURES.lock() {
            paths.remove(&self.0);
        }
    }
}

#[cfg(test)]
pub fn fail_test_fingerprint(path: &std::path::Path) -> FingerprintFailureGuard {
    TEST_FINGERPRINT_FAILURES
        .lock()
        .unwrap()
        .insert(path.to_path_buf());
    FingerprintFailureGuard(path.to_path_buf())
}

/// Trash entries whose post-rename bookkeeping must fail in tests, after the
/// private row and form sidecars have moved but before provenance is written.
#[cfg(test)]
static TEST_TRASH_BOOKKEEPING_FAILURES: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashSet<String>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashSet::new()));

#[cfg(test)]
pub fn fail_test_trash_bookkeeping(entry: &str) {
    TEST_TRASH_BOOKKEEPING_FAILURES
        .lock()
        .unwrap()
        .insert(entry.to_string());
}

#[cfg(test)]
pub fn clear_test_trash_bookkeeping() {
    TEST_TRASH_BOOKKEEPING_FAILURES.lock().unwrap().clear();
}

/// The entry prefix an operation's delete will use. The caller records the
/// destination before the rename and passes this same prefix to the move, so a
/// second that ticks over in between cannot make a replay miss the landed entry.
pub fn trash_entry_prefix(op_id: &str) -> String {
    #[cfg(test)]
    if let Some(nonce) = TEST_TRASH_NONCES
        .lock()
        .ok()
        .and_then(|map| map.get(op_id).copied())
    {
        return format!("{nonce}-{}", trash_op_tag(op_id));
    }
    format!("{}-{}", trash_nonce(), trash_op_tag(op_id))
}

/// Resolve the parts of a move to Trash. A caller-supplied prefix keeps the
/// destination recorded on a delete receipt identical to the entry the rename
/// actually uses.
fn trash_move_parts(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    prefix: Option<&str>,
    expected_identity: Option<(u64, u64)>,
) -> Result<(PathBuf, PathBuf, String, String, String, bool), FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let rel = real_rel(&root, &canonical_rel(rel)?).into_owned();
    if is_internal_temp(&rel) || rel_resolves_to_internal_temp(&root, &rel) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "not found",
        )));
    }
    // A pinned cleanup resolves without following any symlink: a symlink
    // left at the source pointing at the pinned entry elsewhere must not
    // let the identity check pass on the target and then move that entry
    // out of its other location.
    let path = if expected_identity.is_some() {
        resolve_pinned_child(&root, rel.as_ref())?
    } else {
        resolve_child(&root, rel.as_ref())?
    };
    if path == root {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "cannot trash the drive root",
        )));
    }
    let was_dir = std::fs::symlink_metadata(&path)
        .map(|m| m.is_dir())
        .unwrap_or(false);
    // A folder holding private items never goes to the trash: it would carry
    // them out of their owners' sight.
    if was_dir {
        let held = private_inside(&root, &rel);
        if !held.is_empty() {
            return Err(FilesError::HoldsPrivate(held));
        }
    }
    let Some(file_name) = path.file_name().map(|s| s.to_string_lossy().into_owned()) else {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "invalid path",
        )));
    };
    let trash_rel = rel.trim().trim_matches('/').to_string();
    // A private item goes in under its `.luna-` disk name; the entry name is
    // its real name in the trash, as for any other item.
    let private_leaf = crate::private::disk_leaf(&root, &trash_rel);
    let name = if private_leaf.is_some() {
        trash_rel
            .rsplit('/')
            .next()
            .unwrap_or(&file_name)
            .to_string()
    } else {
        file_name
    };
    let prefix = prefix
        .map(str::to_string)
        .unwrap_or_else(|| trash_nonce().to_string());
    Ok((root, path, trash_rel, prefix, name, was_dir))
}

/// The `.luna-trash/...` path this operation will land at. Callers write it to
/// the delete receipt before the rename; a replay that finds the entry there
/// knows the move happened even if the receipt was never marked complete.
pub fn planned_trash_path(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    prefix: &str,
) -> Result<String, FilesError> {
    let (_, _, _, _, name, _) = trash_move_parts(conn, drive_id, rel, Some(prefix), None)?;
    Ok(format!("{TRASH_API_ALIAS}/{prefix}-{name}"))
}

/// Recover the candidate an incomplete receipt already named. A retry that
/// picks a fresh prefix would look for staged form companions at a new entry,
/// find none at the original path, and strand them under the old candidate.
pub fn trash_prefix_from_recorded_path(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    trash_path: &str,
) -> Result<Option<String>, FilesError> {
    let Some(entry) = trash_path.strip_prefix(&format!("{TRASH_API_ALIAS}/")) else {
        return Ok(None);
    };
    let (_, _, _, _, name, _) = trash_move_parts(conn, drive_id, rel, None, None)?;
    let Some(prefix) = entry.strip_suffix(&format!("-{name}")) else {
        return Ok(None);
    };
    if prefix.is_empty() || prefix.contains('/') {
        return Ok(None);
    }
    Ok(Some(prefix.to_string()))
}

/// Device and inode of an on-disk entry. `symlink_metadata` identifies the
/// entry itself rather than whatever a symlink points at.
pub fn entry_identity(meta: &std::fs::Metadata) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (meta.dev(), meta.ino())
}

/// The refusal a destructive operation returns when the entry at the
/// path is no longer the entry the caller pinned: a replacement
/// swapped in between the caller's identity check and this
/// operation's own resolve must neither be trashed nor purged.
pub(crate) const SOURCE_IDENTITY_CHANGED_MSG: &str = "the entry at this path changed";

fn source_identity_error() -> FilesError {
    FilesError::Io(std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        SOURCE_IDENTITY_CHANGED_MSG,
    ))
}

/// Resolve a path a pinned cleanup is about to move or purge, without
/// following any symlink component. A following resolve would hand back
/// the link target's own path, so a symlink swapped in at the pinned
/// path and pointing at the pinned entry elsewhere would pass the
/// identity check on the target and the cleanup would then move or
/// delete that entry out of its other location. The no-follow resolve
/// refuses every symlink component instead, and that refusal is
/// classified as the pinned-identity refusal above, so callers that
/// unwind on [`source_identity_refused`] treat it exactly like an
/// identity mismatch. A missing path is the same refusal: the pinned
/// entry moved away, so the entry this cleanup was pinned to is no
/// longer at the path, and a caller that already retargeted grants
/// must unwind that retarget instead of committing it to a copy
/// whose source cleanup never ran.
fn resolve_pinned_child(root: &Path, rel: &str) -> Result<PathBuf, FilesError> {
    resolve_child_nofollow(root, rel).map_err(|e| match e {
        luna_core::path::PathError::Escape | luna_core::path::PathError::NotFound(_) => {
            source_identity_error()
        }
        other => FilesError::Path(other),
    })
}

/// Whether `error` is the pinned-identity refusal above, so a
/// copy-then-move commit can unwind its grant retarget (and roll
/// its destination copy back) instead of keeping a copy whose
/// grants point at the destination while the source cleanup was
/// refused for a different entry.
pub(crate) fn source_identity_refused(error: &FilesError) -> bool {
    matches!(error, FilesError::Io(e) if e.kind() == std::io::ErrorKind::InvalidData && e.to_string() == SOURCE_IDENTITY_CHANGED_MSG)
}

fn ensure_expected_identity(
    meta: &std::fs::Metadata,
    expected: Option<(u64, u64)>,
) -> Result<(), FilesError> {
    if let Some(expected) = expected
        && (meta.file_type().is_symlink() || entry_identity(meta) != expected)
    {
        return Err(source_identity_error());
    }
    Ok(())
}

fn check_expected_identity(path: &Path, expected: Option<(u64, u64)>) -> Result<(), FilesError> {
    if let Some(expected) = expected {
        // A missing pinned path is an identity refusal, not a plain
        // NotFound: the pinned entry moved away after the caller
        // captured it, so a cleanup that has already retargeted
        // grants must unwind on [`source_identity_refused`] instead
        // of committing those grants to a copy whose source cleanup
        // never ran.
        let meta = std::fs::symlink_metadata(path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                source_identity_error()
            } else {
                FilesError::Io(e)
            }
        })?;
        ensure_expected_identity(&meta, Some(expected))?;
    }
    Ok(())
}

/// Remove the entry at `path` for a test swap below.
#[cfg(test)]
fn remove_test_entry(path: &Path) {
    if std::fs::symlink_metadata(path)
        .map(|meta| meta.is_dir())
        .unwrap_or(false)
    {
        std::fs::remove_dir_all(path).expect("test swap removes the validated entry");
    } else {
        let _ = std::fs::remove_file(path);
    }
}

/// Replace the entry at `path` with a replacement built elsewhere, for
/// the test swaps below.
#[cfg(test)]
fn apply_test_entry_swap(path: &Path, replacement: &Path) {
    remove_test_entry(path);
    std::fs::rename(replacement, path).expect("test swap installs the replacement");
}

/// Test-only one-shot swaps for the pinned trash rename race:
/// registered by the validated source path, taken immediately before
/// the rename into Trash but after the final identity check. The
/// swap replaces the validated entry at its path with a replacement
/// built elsewhere, standing in for an entry changed in exactly the
/// window between that check and the rename, so only a landed
/// identity check after the rename can refuse it.
#[cfg(test)]
static TEST_TRASH_RENAME_SWAPS: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<PathBuf, PathBuf>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

#[cfg(test)]
pub fn register_test_trash_rename_swap(validated: &Path, replacement: &Path) {
    let key = std::fs::canonicalize(validated).unwrap_or_else(|_| validated.to_path_buf());
    TEST_TRASH_RENAME_SWAPS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(key, replacement.to_path_buf());
}

#[cfg(test)]
fn take_test_trash_rename_swap(validated: &Path) -> Option<PathBuf> {
    let mut swaps = TEST_TRASH_RENAME_SWAPS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(replacement) = swaps.remove(validated) {
        return Some(replacement);
    }
    let canonical = std::fs::canonicalize(validated).ok()?;
    swaps.remove(&canonical)
}

/// Test-only one-shot removals for the pinned trash final check:
/// registered by the validated source path, taken immediately
/// before the final identity check in the trash move. The removal
/// takes the validated entry away with no replacement installed,
/// standing in for a pinned source that moved away in exactly that
/// window, so only classifying the missing path as an identity
/// refusal can refuse the cleanup.
#[cfg(test)]
static TEST_TRASH_FINAL_CHECK_REMOVALS: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashSet<PathBuf>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashSet::new()));

#[cfg(test)]
pub fn register_test_trash_final_check_removal(validated: &Path) {
    let key = std::fs::canonicalize(validated).unwrap_or_else(|_| validated.to_path_buf());
    TEST_TRASH_FINAL_CHECK_REMOVALS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(key);
}

#[cfg(test)]
fn take_test_trash_final_check_removal(validated: &Path) -> bool {
    let mut removals = TEST_TRASH_FINAL_CHECK_REMOVALS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if removals.remove(validated) {
        return true;
    }
    match std::fs::canonicalize(validated) {
        Ok(canonical) => removals.remove(&canonical),
        Err(_) => false,
    }
}

/// BLAKE3 of a regular file's bytes plus its length. Filesystems can hand a
/// replacement the same device/inode pair once the original was unlinked, and
/// an in-place rewrite keeps the pair even while the bytes change; neither
/// trick can reproduce this fingerprint. Folders have no fingerprint; a
/// regular file that cannot be read is refused rather than downgraded to
/// filesystem identity alone.
fn source_fingerprint(path: &Path) -> Result<(Option<String>, Option<u64>), FilesError> {
    let meta = std::fs::symlink_metadata(path).map_err(FilesError::Io)?;
    if !meta.is_file() {
        return Ok((None, None));
    }
    let mut file = std::fs::File::open(path).map_err(FilesError::Io)?;
    let proof = fingerprint_open(&mut file, path)?;
    Ok((Some(proof.hash), Some(proof.size)))
}

/// Change times from one handle, as (seconds, nanoseconds). A same-length
/// rewrite leaves dev, inode and length untouched but moves both timestamps.
fn change_times(meta: &std::fs::Metadata) -> ((i64, i64), (i64, i64)) {
    use std::os::unix::fs::MetadataExt;
    (
        (meta.mtime(), meta.mtime_nsec()),
        (meta.ctime(), meta.ctime_nsec()),
    )
}

/// Does an entry still have the length and change times the proof was taken
/// from? Called on the same entry whose bytes the proof describes.
fn source_meta_matches(meta: &std::fs::Metadata, proof: &SourceContent) -> bool {
    meta.len() == proof.size && change_times(meta) == (proof.mtime, proof.ctime)
}

/// Hash an open handle and take its identity from that SAME handle. A separate
/// path lookup after the read confirms the path still names the unchanged file
/// we read, so bytes from one file can never be paired with a replacement's
/// dev/inode, even when the rewrite kept the length.
fn fingerprint_open(file: &mut std::fs::File, path: &Path) -> Result<SourceContent, FilesError> {
    use std::io::Read;
    #[cfg(test)]
    if TEST_FINGERPRINT_FAILURES
        .lock()
        .ok()
        .is_some_and(|paths| paths.contains(path))
    {
        return Err(FilesError::Io(std::io::Error::other(
            "test fingerprint read failure",
        )));
    }
    let open_meta = file.metadata().map_err(FilesError::Io)?;
    let (dev, ino) = entry_identity(&open_meta);
    let size = open_meta.len();
    let (mtime, ctime) = change_times(&open_meta);
    let mut hasher = blake3::Hasher::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(FilesError::Io)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let hash = hasher.finalize().to_hex().to_string();
    let after = std::fs::symlink_metadata(path).map_err(FilesError::Io)?;
    if !after.is_file()
        || entry_identity(&after) != (dev, ino)
        || change_times(&after) != (mtime, ctime)
        || after.len() != size
    {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "the file changed during the content read",
        )));
    }
    Ok(SourceContent {
        dev,
        ino,
        size,
        hash,
        mtime,
        ctime,
    })
}

/// Content identity read before the database lock is taken. The dev/inode,
/// length and change times are checked again under the lock before the hash is
/// used, so a same-length rewrite cannot inherit this proof.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceContent {
    pub dev: u64,
    pub ino: u64,
    pub size: u64,
    pub hash: String,
    /// (seconds, nanoseconds) of the open handle's mtime.
    pub mtime: (i64, i64),
    /// (seconds, nanoseconds) of the open handle's ctime. An mtime restored by
    /// a writer still leaves this changed.
    pub ctime: (i64, i64),
}

/// Whether a landed trash entry belongs to a receipt. `NeedContent` means the
/// proof has to be hashed outside the database lock: a large file must never
/// be read while every other database request waits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrashEntryMatch {
    Yes,
    No,
    NeedContent,
}

/// Hash an on-disk entry without holding the database mutex. Folders and
/// missing entries have nothing to hash and answer `None`.
pub fn source_content_at(path: &Path) -> Result<Option<SourceContent>, FilesError> {
    let meta = std::fs::symlink_metadata(path).map_err(FilesError::Io)?;
    if !meta.is_file() {
        return Ok(None);
    }
    let mut file = std::fs::File::open(path).map_err(FilesError::Io)?;
    Ok(Some(fingerprint_open(&mut file, path)?))
}

/// Does the entry still have the identity and change times the unlocked read
/// saw? Called under the database lock just before the receipt is committed or
/// the file moves. A rewrite of the same bytes at the same length changes the
/// timestamps, so it cannot reuse a proof taken before the rewrite.
pub fn source_content_still_matches(path: &Path, proof: &SourceContent) -> bool {
    std::fs::symlink_metadata(path)
        .map(|meta| {
            entry_identity(&meta) == (proof.dev, proof.ino) && source_meta_matches(&meta, proof)
        })
        .unwrap_or(false)
}

/// On-disk path of a source entry, so a caller can hash it before taking the
/// global database lock. Private items keep an opaque name there.
pub fn source_disk_path(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<PathBuf, FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let canonical = canonical_rel(rel)?;
    let real = real_rel(&root, &canonical);
    // The move resolves with the same jail: an intermediate symlink must not
    // send the proof read outside the drive root. `resolve_child` applies the
    // private-name mapping itself, so pass the logical path, not a translated
    // one (which would fail the private-boundary check).
    resolve_child(&root, real.as_ref().trim().trim_matches('/')).map_err(FilesError::Path)
}

/// Whether a regular file currently sits at the source path. The HTTP path
/// calls this under the database lock: when an unlocked read found no proof,
/// it must ask for a fresh one outside the lock rather than hash here and
/// stall every other database request. Folders and missing entries need no
/// hash.
pub fn source_needs_proof(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<bool, FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let canonical = canonical_rel(rel)?;
    let real = real_rel(&root, &canonical);
    let original = real.as_ref().trim().trim_matches('/');
    let source = root.join(crate::private::disk_rel(&root, original));
    Ok(std::fs::symlink_metadata(source).is_ok_and(|meta| meta.is_file()))
}

/// Where a receipt's planned destination actually lives on disk. Private
/// entries keep an opaque `.luna-` name there, and a daemon that stopped just
/// after the rename may still have their row at the original path, so both
/// spellings are checked before concluding the move never landed.
/// An on-disk candidate is only usable if following its symlinks still lands
/// under the drive root. This is the same confinement `resolve_child` gives
/// the move; opaque private names cannot go through the path jail directly.
/// Only a missing entry yields `None`. Any other lookup failure is returned:
/// a Trash path that is temporarily unreadable is not proof that the document
/// never landed, and recovery must keep its journal until it can look again.
fn confined_existing(root: &Path, candidate: &Path) -> Result<Option<PathBuf>, FilesError> {
    let canonical_root = root.canonicalize().map_err(FilesError::Io)?;
    match candidate.canonicalize() {
        Ok(resolved) => Ok(resolved.starts_with(&canonical_root).then_some(resolved)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(FilesError::Io(e)),
    }
}

pub fn trash_entry_disk_path(
    conn: &rusqlite::Connection,
    drive_id: &str,
    original_rel: &str,
    trash_path: &str,
) -> Result<Option<PathBuf>, FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    // Keep the canonical strings alive while their translated paths are used.
    let canonical_trash = canonical_rel(trash_path)?;
    let real = real_rel(&root, &canonical_trash);
    let direct = root.join(real.as_ref());
    if let Some(path) = confined_existing(&root, &direct)? {
        return Ok(Some(path));
    }
    let layout = crate::drives::layout::Layout::detect(&root).ok_or_else(|| {
        FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "drive is not adopted",
        ))
    })?;
    let canonical_original = canonical_rel(original_rel)?;
    let original = real_rel(&root, &canonical_original);
    for rel in [real.as_ref(), original.as_ref()] {
        let Some(leaf) = crate::private::disk_leaf(&root, rel) else {
            continue;
        };
        let candidate = layout.trash_dir(&root).join(leaf);
        if let Some(path) = confined_existing(&root, &candidate)? {
            return Ok(Some(path));
        }
    }
    Ok(None)
}

/// Whether a receipt's planned trash destination now holds an entry.
pub fn trash_entry_exists(
    conn: &rusqlite::Connection,
    drive_id: &str,
    original_rel: &str,
    trash_path: &str,
) -> Result<bool, FilesError> {
    Ok(trash_entry_disk_path(conn, drive_id, original_rel, trash_path)?.is_some())
}

/// Whether the entry a receipt points at really belongs to that operation's
/// move. An incomplete receipt written before the rename can name a first
/// candidate occupied by an unrelated entry of the same name (and even of the
/// same size); completing it there would rewrite that entry's provenance.
/// Identity is checked on the actual on-disk entry, including a private item
/// under its opaque name, and the bytes are compared with the snapshot taken
/// before the rename: an inode number can be reused, its contents cannot.
pub fn trash_entry_matches(
    conn: &rusqlite::Connection,
    drive_id: &str,
    original_rel: &str,
    trash_path: &str,
    op_id: &str,
    snapshot: &db::DeleteSnapshot,
) -> Result<bool, FilesError> {
    Ok(trash_entry_matches_with_content(
        conn,
        drive_id,
        original_rel,
        trash_path,
        op_id,
        snapshot,
        None,
    )? == TrashEntryMatch::Yes)
}

/// [`trash_entry_matches`] with the landed entry's fingerprint read before the
/// DB lock. The proof's dev/inode and length are rechecked against the entry
/// under the lock, so a swap during the read cannot satisfy the receipt. When
/// no proof is supplied but bytes are needed, answer `NeedContent` instead of
/// hashing here: the caller collects it outside the lock and retries.
#[allow(clippy::too_many_arguments)]
pub fn trash_entry_matches_with_content(
    conn: &rusqlite::Connection,
    drive_id: &str,
    original_rel: &str,
    trash_path: &str,
    op_id: &str,
    snapshot: &db::DeleteSnapshot,
    content: Option<&SourceContent>,
) -> Result<TrashEntryMatch, FilesError> {
    let Some(entry) = trash_path.strip_prefix(&format!("{TRASH_API_ALIAS}/")) else {
        return Ok(TrashEntryMatch::No);
    };
    // Receipt moves name entries `{time-nonce}-{op-tag}[-{n}]-{name}`. The tag
    // is the second segment and stays the same across retries of one op.
    let tag = trash_op_tag(op_id).to_string();
    if entry.split('-').nth(1) != Some(tag.as_str()) {
        return Ok(TrashEntryMatch::No);
    }
    let Some(expected) = snapshot.source_identity() else {
        return Ok(TrashEntryMatch::No);
    };
    let Some(path) = trash_entry_disk_path(conn, drive_id, original_rel, trash_path)? else {
        return Ok(TrashEntryMatch::No);
    };
    let Ok(meta) = std::fs::symlink_metadata(&path) else {
        return Ok(TrashEntryMatch::No);
    };
    if entry_identity(&meta) != expected {
        return Ok(TrashEntryMatch::No);
    }
    match snapshot.source_content() {
        Some((hash, size)) => match content {
            Some(proof) => Ok(
                if proof.hash == hash
                    && proof.size == size
                    && source_content_still_matches(&path, proof)
                {
                    TrashEntryMatch::Yes
                } else {
                    TrashEntryMatch::No
                },
            ),
            None => Ok(TrashEntryMatch::NeedContent),
        },
        // Folders have only their filesystem identity to go on.
        None => Ok(TrashEntryMatch::Yes),
    }
}

/// Path-grant ids at or under `path`, captured before a receipt's rename so
/// a replay revokes exactly those rows and never a grant a replacement
/// earned afterwards at the original path. The capture uses the same rules
/// as a rollback revoke: a grant stored under different capitals on a
/// case-insensitive drive names this entry too, so its id is persisted with
/// the receipt instead of surviving for a replacement at the path.
fn subject_ids_under(
    conn: &rusqlite::Connection,
    drive_id: &str,
    root: &Path,
    path: &str,
) -> Result<Vec<String>, FilesError> {
    let captured = capture_trash_subjects(conn, drive_id, root, path)?;
    let mut ids = captured.members;
    ids.extend(captured.links);
    Ok(ids)
}

/// Revoke exactly the grants a captured snapshot names, rather than every
/// grant currently attached to the original path.
fn drop_subject_ids(conn: &rusqlite::Connection, ids: &[String]) -> Result<(), FilesError> {
    for table in ["access_members", "access_links"] {
        for id in ids {
            conn.execute(
                &format!("DELETE FROM {table} WHERE id = ?1"),
                rusqlite::params![id],
            )
            .map_err(|e| FilesError::Db(e.into()))?;
        }
    }
    Ok(())
}

/// The facts a delete receipt records before its rename: the source entry's
/// filesystem identity plus the rows and grants that belonged to it.
pub fn trash_move_snapshot(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<db::DeleteSnapshot, FilesError> {
    trash_move_snapshot_with_content(conn, drive_id, rel, None)
}

/// [`trash_move_snapshot`] with a fingerprint read taken before the DB lock.
/// A supplied proof's identity is rechecked here, under the lock, before its
/// hash is recorded: an entry swapped in during the unlocked read cannot
/// inherit the bytes of the one that was hashed.
pub fn trash_move_snapshot_with_content(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    content: Option<&SourceContent>,
) -> Result<db::DeleteSnapshot, FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let canonical = canonical_rel(rel)?;
    let real = real_rel(&root, &canonical);
    let original = real.as_ref().trim().trim_matches('/').to_string();
    // The disk path is captured before anything moves: a private form's
    // answers sidecar sits beside this spelling, and a later repath of the
    // private row makes it impossible to translate from the logical path.
    let disk_path = crate::private::disk_rel(&root, &original);
    let source = root.join(&disk_path);
    let (mut source_dev, mut source_ino) = std::fs::symlink_metadata(&source)
        .map(|meta| {
            let (dev, ino) = entry_identity(&meta);
            (Some(dev), Some(ino))
        })
        .unwrap_or((None, None));
    let (source_hash, source_size) = match content {
        Some(proof) => {
            if !source_content_still_matches(&source, proof) {
                return Err(FilesError::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "the source changed during the content read",
                )));
            }
            // The proof's identity came from the open handle that was hashed,
            // not a later path lookup that might name a replacement.
            source_dev = Some(proof.dev);
            source_ino = Some(proof.ino);
            (Some(proof.hash.clone()), Some(proof.size))
        }
        // Never hash here: the caller holds the global database mutex. A
        // regular file that appeared after the caller's unlocked proof check
        // must be fingerprinted outside the lock and passed back in, so every
        // other database request keeps running. Folders and missing entries
        // have no bytes to fingerprint either way.
        None => (None, None),
    };
    let item = crate::private::item_at(&root, &original);
    let boundary = crate::private::boundary_for(&root, &original);
    let private_id = item.as_ref().map(|i| i.id.clone()).unwrap_or_default();
    let private_owner = item
        .as_ref()
        .map(|i| i.owner.clone())
        .or_else(|| boundary.as_ref().map(|b| b.owner.clone()))
        .unwrap_or_default();
    let private_path = item
        .as_ref()
        .map(|i| i.path.clone())
        .or_else(|| boundary.map(|b| b.path))
        .unwrap_or_default();
    Ok(db::DeleteSnapshot {
        source_dev,
        source_ino,
        source_hash,
        source_size,
        private_id,
        original_path: original.clone(),
        source_disk_path: disk_path,
        private_owner,
        private_path,
        grant_ids: subject_ids_under(conn, drive_id, &root, &original)?,
    })
}

/// Does the entry currently at `rel` still have the identity the receipt
/// captured before its rename? A replay that found no landed entry may only
/// resume against that same entry: a replacement can reuse the name, the size
/// and even the device/inode pair after an unlink, but not the original bytes.
pub fn source_identity_matches(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    snapshot: &db::DeleteSnapshot,
) -> Result<bool, FilesError> {
    source_identity_matches_with_content(conn, drive_id, rel, snapshot, None)
}

/// [`source_identity_matches`] with a fingerprint captured outside the lock.
pub fn source_identity_matches_with_content(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    snapshot: &db::DeleteSnapshot,
    content: Option<&SourceContent>,
) -> Result<bool, FilesError> {
    let Some(expected) = snapshot.source_identity() else {
        return Ok(false);
    };
    let actual = trash_move_snapshot_with_content(conn, drive_id, rel, content)?;
    if actual.source_identity() != Some(expected) {
        return Ok(false);
    }
    match snapshot.source_content() {
        Some((hash, size)) => Ok(actual.source_content() == Some((hash, size))),
        // Folders and entries that could not be hashed before the rename have
        // no stronger identity than their device and inode.
        None => Ok(true),
    }
}

/// Move a file or folder to the drive's `{prefix}-trash` dir on the same
/// drive (atomic rename, same filesystem). Returns the `.luna-trash/...`
/// API-alias path.
pub fn delete_to_trash(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<String, FilesError> {
    delete_to_trash_prefixed(conn, drive_id, rel, None)
}

/// As [`delete_to_trash`], but refuses with
/// [`source_identity_refused`] when the entry `rel` resolves to is
/// not the pinned entry `expected_identity` (a replacement swapped
/// in after the caller validated the source). The check runs on
/// the resolved path before anything moves and again immediately
/// before the rename into Trash, so a replacement landing in the
/// gap between the caller's check and this move is left standing
/// instead of being trashed. `None` keeps the plain behaviour.
pub fn delete_to_trash_expecting_identity(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    expected_identity: Option<(u64, u64)>,
) -> Result<String, FilesError> {
    delete_to_trash_with_destination_inner(
        conn,
        drive_id,
        rel,
        None,
        false,
        None,
        |_| Ok(()),
        false,
        expected_identity,
    )
    .map(|(trash, _)| trash)
}

/// As [`delete_to_trash`], with the entry prefix a delete receipt recorded
/// before the rename. Ordinary callers pass `None` and get a fresh nonce.
pub fn delete_to_trash_prefixed(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    prefix: Option<&str>,
) -> Result<String, FilesError> {
    delete_to_trash_with_destination(conn, drive_id, rel, prefix, false, None, |_| Ok(()))
}

/// Provenance for an entry still at its original path. This is written to the
/// drive's trash metadata before the rename, so an entry can never appear in
/// Trash without the facts that decide who may see it -- not after a crash
/// between the rename and the bookkeeping, and not when that bookkeeping fails.
fn trash_meta_before_move(
    conn: &rusqlite::Connection,
    drive_id: &str,
    original_rel: &str,
) -> Result<TrashMeta, FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let trash_rel = real_rel(&root, &canonical_rel(original_rel)?)
        .into_owned()
        .trim()
        .trim_matches('/')
        .to_string();
    let provenance = crate::private::item_at(&root, &trash_rel)
        .map(|item| crate::private::Boundary {
            path: trash_rel.clone(),
            owner: item.owner,
        })
        .or_else(|| crate::private::boundary_for(&root, &trash_rel));
    Ok(TrashMeta {
        original_path: trash_rel,
        private_owner: provenance
            .as_ref()
            .map(|b| b.owner.clone())
            .unwrap_or_default(),
        private_path: provenance.map(|b| b.path).unwrap_or_default(),
    })
}

/// Where a receipted form's answers and uploads are staged while the document
/// rename is still in flight. A collision can move the companions between
/// candidates, so the row names both the entry they are coming from and the
/// entry they are going to. A crash can stop before or after the companion
/// move; replay finds whichever entry holds the sidecars and finishes the
/// transfer before the document is renamed there.
const TRASH_FORM_STAGING_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS trash_form_staging (
     op_id TEXT PRIMARY KEY,
     entry TEXT NOT NULL,
     source_entry TEXT NOT NULL DEFAULT '',
     uploads_from TEXT NOT NULL DEFAULT '',
     answers_from TEXT NOT NULL DEFAULT '',
     answers_sources TEXT NOT NULL DEFAULT '',
     drive_id TEXT NOT NULL DEFAULT '',
     path TEXT NOT NULL DEFAULT '',
     user_id TEXT NOT NULL DEFAULT '',
     snapshot TEXT NOT NULL DEFAULT ''
  )";

fn ensure_trash_form_staging_source(conn: &rusqlite::Connection) -> Result<(), FilesError> {
    conn.execute_batch(TRASH_FORM_STAGING_SCHEMA)
        .map_err(|e| FilesError::Db(e.into()))?;
    for column in [
        "source_entry",
        "uploads_from",
        "answers_from",
        "answers_sources",
        "drive_id",
        "path",
        "user_id",
        "snapshot",
    ] {
        let has: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('trash_form_staging') WHERE name = ?1",
                rusqlite::params![column],
                |row| row.get(0),
            )
            .map_err(|e| FilesError::Db(e.into()))?;
        if has == 0 {
            conn.execute_batch(&format!(
                "ALTER TABLE trash_form_staging ADD COLUMN {column} TEXT NOT NULL DEFAULT ''"
            ))
            .map_err(|e| FilesError::Db(e.into()))?;
        }
    }
    Ok(())
}

/// Record both ends of a companion transfer. The destination alone is not
/// enough: a crash between this note and the move must still say where the
/// companions are, or a replay would look in an empty candidate.
pub fn note_trash_form_staging_transfer(
    conn: &rusqlite::Connection,
    op_id: &str,
    source_entry: &str,
    entry: &str,
) -> Result<(), FilesError> {
    ensure_trash_form_staging_source(conn)?;
    conn.execute(
        "INSERT INTO trash_form_staging (op_id, entry, source_entry)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(op_id) DO UPDATE SET
             entry = excluded.entry,
             source_entry = excluded.source_entry",
        rusqlite::params![op_id, entry, source_entry],
    )
    .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Record the candidate, both companion sources and every endpoint that may
/// still hold part of the answers SQLite family in one write. A collision retry
/// advances the candidate; replacing the row without the accumulated endpoints
/// would leave a later replay looking only at the new candidate and stranding a
/// WAL or journal at an earlier one. The staging identity is written here too,
/// so intake and other deletes can find a pending move without a receipt.
#[allow(clippy::too_many_arguments)]
pub fn note_trash_form_staging_state(
    conn: &rusqlite::Connection,
    op_id: &str,
    drive_id: &str,
    path: &str,
    source_entry: &str,
    entry: &str,
    uploads_from: Option<&std::path::Path>,
    answers_from: Option<&std::path::Path>,
    answer_sources: &[PathBuf],
) -> Result<(), FilesError> {
    ensure_trash_form_staging_source(conn)?;
    let uploads = uploads_from
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let answers = answers_from
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let sources: Vec<String> = answer_sources
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    let json = serde_json::to_string(&sources).unwrap_or_else(|_| "[]".to_string());
    // Keep the receipt's owner and pre-rename facts on the staging row itself.
    // The receipt payload is cleared at expiry, but a staged move must still
    // be recoverable after the client's retry window has closed.
    let (user_id, snapshot) = match crate::db::get_delete_receipt(conn, op_id) {
        Ok(Some(receipt)) => (
            receipt.user_id,
            serde_json::to_string(&receipt.snapshot).unwrap_or_default(),
        ),
        _ => (String::new(), String::new()),
    };
    conn.execute(
        "INSERT OR REPLACE INTO trash_form_staging
             (op_id, entry, source_entry, uploads_from, answers_from, answers_sources,
              drive_id, path, user_id, snapshot)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        rusqlite::params![
            op_id,
            entry,
            source_entry,
            uploads,
            answers,
            json,
            drive_id,
            path,
            user_id,
            snapshot
        ],
    )
    .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

pub fn note_trash_form_staging(
    conn: &rusqlite::Connection,
    op_id: &str,
    entry: &str,
) -> Result<(), FilesError> {
    note_trash_form_staging_transfer(conn, op_id, entry, entry)
}

/// Where each companion of a staged form currently sits, as the form document
/// path its sidecars are named after. Either can be the live form or a Trash
/// entry, independently of the other: a crash between the two moves leaves the
/// uploads at one endpoint and the answers at the other.
#[derive(Debug, Clone)]
pub struct StagedFormSidecars {
    pub uploads_from: Option<PathBuf>,
    pub answers_from: Option<PathBuf>,
}

/// Record where each companion is before and after its own move. An empty
/// path means the companion was not found at any candidate; replay then falls
/// back to the form's original path.
pub fn note_trash_form_staging_sidecar_paths(
    conn: &rusqlite::Connection,
    op_id: &str,
    uploads_from: Option<&std::path::Path>,
    answers_from: Option<&std::path::Path>,
) -> Result<(), FilesError> {
    ensure_trash_form_staging_source(conn)?;
    let uploads = uploads_from
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let answers = answers_from
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    conn.execute(
        "UPDATE trash_form_staging SET uploads_from = ?1, answers_from = ?2 WHERE op_id = ?3",
        rusqlite::params![uploads, answers, op_id],
    )
    .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

pub fn trash_form_staging_sidecar_paths(
    conn: &rusqlite::Connection,
    op_id: &str,
) -> Result<Option<StagedFormSidecars>, FilesError> {
    use rusqlite::OptionalExtension;
    let exists = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'trash_form_staging'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(None);
    }
    ensure_trash_form_staging_source(conn)?;
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT uploads_from, answers_from FROM trash_form_staging WHERE op_id = ?1",
            rusqlite::params![op_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(row.map(|(uploads, answers)| StagedFormSidecars {
        uploads_from: if uploads.is_empty() {
            None
        } else {
            Some(PathBuf::from(uploads))
        },
        answers_from: if answers.is_empty() {
            None
        } else {
            Some(PathBuf::from(answers))
        },
    }))
}

/// Every disk endpoint that may still hold SQLite files of a staged form's
/// answers. A collision advances the entry and a crash can split the file
/// family across endpoints, so the set accumulates across retries instead of
/// being rebuilt from the current candidate. Paths are stored as JSON so a
/// path with any separator stays one endpoint.
pub fn note_trash_form_staging_answer_sources(
    conn: &rusqlite::Connection,
    op_id: &str,
    sources: &[PathBuf],
) -> Result<(), FilesError> {
    ensure_trash_form_staging_source(conn)?;
    let paths: Vec<String> = sources
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    let json = serde_json::to_string(&paths).unwrap_or_else(|_| "[]".to_string());
    conn.execute(
        "UPDATE trash_form_staging SET answers_sources = ?1 WHERE op_id = ?2",
        rusqlite::params![json, op_id],
    )
    .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

pub fn trash_form_staging_answer_sources(
    conn: &rusqlite::Connection,
    op_id: &str,
) -> Result<Vec<PathBuf>, FilesError> {
    use rusqlite::OptionalExtension;
    let exists = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'trash_form_staging'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(Vec::new());
    }
    ensure_trash_form_staging_source(conn)?;
    let raw: Option<String> = conn
        .query_row(
            "SELECT answers_sources FROM trash_form_staging WHERE op_id = ?1",
            rusqlite::params![op_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(raw
        .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
        .unwrap_or_default()
        .into_iter()
        .map(PathBuf::from)
        .collect())
}

/// `(source, destination)` entries of an in-flight companion transfer. Rows
/// written before the source was journalled name the same entry for both.
pub fn trash_form_staging_pair(
    conn: &rusqlite::Connection,
    op_id: &str,
) -> Result<Option<(String, String)>, FilesError> {
    use rusqlite::OptionalExtension;
    let exists = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'trash_form_staging'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(None);
    }
    ensure_trash_form_staging_source(conn)?;
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT entry, source_entry FROM trash_form_staging WHERE op_id = ?1",
            rusqlite::params![op_id],
            |row| {
                let entry: String = row.get(0)?;
                let source: String = row.get(1)?;
                Ok((
                    if source.is_empty() {
                        entry.clone()
                    } else {
                        source
                    },
                    entry,
                ))
            },
        )
        .optional()
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(row)
}

pub fn trash_form_staging(
    conn: &rusqlite::Connection,
    op_id: &str,
) -> Result<Option<String>, FilesError> {
    Ok(trash_form_staging_pair(conn, op_id)?.map(|(_, entry)| entry))
}

/// True while a receipted form delete has companions staged at a Trash entry
/// and has not finished. A process that stops between staging the answers and
/// renaming the document leaves the live form in place with no in-memory lock;
/// a submission arriving then would open a fresh answers database at that path.
/// Replay would trust the staged database and retire the new one, losing every
/// answer taken after the crash, so intake refuses while this row is pending.
/// The identity lives on the staging row itself: pruning an old receipt clears
/// its drive and path but must not reopen intake for a still-staged form.
/// `except_op` lets the delete that owns the staging row finish its own retry.
pub fn form_delete_staging_pending(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    except_op: Option<&str>,
) -> Result<bool, FilesError> {
    let has_staging = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'trash_form_staging'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !has_staging {
        return Ok(false);
    }
    let except = except_op.unwrap_or("");
    // A path names the same entry whatever capitals it uses on a drive whose
    // format ignores case. Compare with the drive's own name fold
    // (`FsRules::name_key`, so the Greek sigma spellings fold together the
    // way exFAT treats them as one name), so a MOVE, DELETE or overwrite
    // that only changes capitalization cannot reach a form whose answers
    // are staged. A drive missing from the index (or unplugged) keeps the
    // exact match.
    let root = db::get_drive(conn, drive_id)
        .ok()
        .flatten()
        .filter(|drive| !drive.mount_point.is_empty())
        .map(|drive| PathBuf::from(drive.mount_point));
    let rules = root.as_deref().map(fsrules::rules_at);
    let key = |s: &str| match &rules {
        Some(rules) => rules.name_key(s),
        None => s.to_string(),
    };
    // A form can also be staged *inside* a folder someone now wants to trash.
    // Moving that folder would strand the answers at the earlier Trash entry,
    // just as moving the form itself would, so compare every staged path as a
    // path prefix rather than by exact equality. Compare in Rust: a SQL LIKE
    // would treat `%` and `_` in a file name as wildcards. When both sides
    // resolve to a stored logical path by identity, compare those exactly:
    // a staged path recorded under a kernel alias (a VFAT short name in an
    // ancestor) folds to a different string than the stored spelling, so
    // the folded comparison alone would miss it.
    let rel_raw = rel.trim_end_matches('/');
    let resolved_rel = root
        .as_deref()
        .and_then(|root| resolve_stored_logical(root, rel_raw));
    let rel = key(rel_raw);
    let prefix = if rel.is_empty() {
        String::new()
    } else {
        format!("{rel}/")
    };
    let mut stmt = conn
        .prepare("SELECT op_id, path FROM trash_form_staging WHERE drive_id = ?1")
        .map_err(|e| FilesError::Db(e.into()))?;
    let staged = stmt
        .query_map(rusqlite::params![drive_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| FilesError::Db(e.into()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| FilesError::Db(e.into()))?;
    drop(stmt);
    Ok(staged.into_iter().any(|(op, path)| {
        let path_raw = path.trim_end_matches('/');
        if let (Some(resolved_rel), Some(resolved_path)) = (
            &resolved_rel,
            root.as_deref()
                .and_then(|root| resolve_stored_logical(root, path_raw)),
        ) {
            let descendant = !resolved_rel.is_empty()
                && resolved_path != *resolved_rel
                && crate::access::path_contains(resolved_rel, &resolved_path);
            // The owning operation may retry its own form, but no operation
            // may move a parent folder out from under staged answers.
            descendant || (op != except && resolved_path == *resolved_rel)
        } else {
            let path = key(path_raw);
            let descendant = !prefix.is_empty() && path.starts_with(&prefix);
            // The owning operation may retry its own form, but no operation
            // may move a parent folder out from under staged answers.
            descendant || (op != except && path == rel)
        }
    }))
}

/// A rename or move would carry a form (or its parent) away from the Trash
/// candidate that still holds its staged answers and uploads. Report the same
/// "try again" conflict a fresh delete gets, without moving anything.
pub(crate) fn form_staging_busy() -> FilesError {
    FilesError::Io(std::io::Error::new(
        std::io::ErrorKind::ResourceBusy,
        "This form is still being moved to the trash. Try again in a moment.",
    ))
}

/// Is this the staged-form "try again" conflict? Every save path maps it to
/// an HTTP 409, so the guard can be added at the disk commit without losing
/// the plain-language refusal an earlier check would have given.
pub fn is_form_staging_busy(err: &FilesError) -> bool {
    matches!(err, FilesError::Io(e) if e.kind() == std::io::ErrorKind::ResourceBusy)
}

/// Did the form still at `path` keep the bytes the staged move recorded?
///
/// Device and inode alone are not enough: an in-place PUT rewrites the same
/// entry, so recovery would hand the old answers to a document that is no
/// longer the one whose delete was staged. A form document is small, so its
/// hash is read here even though recovery holds the database lock; keeping
/// the journal is worse than a brief wait. Folders and entries captured
/// without a content proof have nothing stronger than their identity.
fn staged_form_source_unchanged(
    path: &Path,
    meta: &std::fs::Metadata,
    snapshot: &db::DeleteSnapshot,
) -> Result<bool, FilesError> {
    if !meta.is_file() {
        return Ok(false);
    }
    let Some((hash, size)) = snapshot.source_content() else {
        return Ok(true);
    };
    if meta.len() != size {
        return Ok(false);
    }
    let mut file = std::fs::File::open(path).map_err(FilesError::Io)?;
    let mut hasher = blake3::Hasher::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = std::io::Read::read(&mut file, &mut buf).map_err(FilesError::Io)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().to_hex().to_string() == hash)
}

/// Check the staging journal and install a temp file under one DB lock.
///
/// An overwrite of a form whose delete is still staged would replace the
/// document the journal names; expiry recovery then clears the journal while
/// the answers stay in Trash. The check and the disk commit must be one
/// critical section: checking first and installing after the lock is released
/// lets a delete stage the form in between. Callers that have no request-level
/// DB handle may use [`install_temp_checked_with_db`] instead.
pub fn install_temp_checked(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    temp: &Path,
    dest: &Path,
    overwrite: bool,
) -> Result<(), FilesError> {
    if overwrite && form_delete_staging_pending(conn, drive_id, rel, None)? {
        return Err(form_staging_busy());
    }
    install_temp(temp, dest, overwrite)
}

/// [`install_temp_checked`] for background flushes, which hold no connection
/// of their own. The lock is taken here and kept across the disk commit.
pub fn install_temp_checked_with_db(
    db: &std::sync::Arc<crate::Db>,
    drive_id: &str,
    rel: &str,
    temp: &Path,
    dest: &Path,
    overwrite: bool,
) -> Result<(), FilesError> {
    let conn = db
        .lock()
        .map_err(|_| FilesError::Db(std::io::Error::other("Luna's index is busy").into()))?;
    install_temp_checked(&conn, drive_id, rel, temp, dest, overwrite)
}

/// The identity a staged move needs when its receipt is no longer usable.
#[derive(Debug, Clone)]
pub struct FormStagingIdentity {
    pub drive_id: String,
    pub path: String,
    pub user_id: String,
    pub snapshot: db::DeleteSnapshot,
}

pub fn trash_form_staging_identity(
    conn: &rusqlite::Connection,
    op_id: &str,
) -> Result<Option<FormStagingIdentity>, FilesError> {
    use rusqlite::OptionalExtension;
    let exists = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'trash_form_staging'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(None);
    }
    ensure_trash_form_staging_source(conn)?;
    let row: Option<(String, String, String, String)> = conn
        .query_row(
            "SELECT drive_id, path, user_id, snapshot FROM trash_form_staging WHERE op_id = ?1",
            rusqlite::params![op_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(
        row.map(|(drive_id, path, user_id, snapshot)| FormStagingIdentity {
            drive_id,
            path,
            user_id,
            snapshot: serde_json::from_str(&snapshot).unwrap_or_default(),
        }),
    )
}

/// Resolve a form delete whose receipt has outlived its retry window. The
/// staging row is kept deliberately while the move is in flight, so a client
/// that never retries must not leave the live form blocked for ever. When the
/// document landed, finish the move with the facts captured before the rename;
/// when it never moved, bring the staged companions back to the verified live
/// form instead of handing its answers to a later delete or submission.
pub fn reconcile_expired_form_staging(
    conn: &rusqlite::Connection,
    op_id: &str,
    user_id: &str,
) -> Result<bool, FilesError> {
    let Some(staged) = trash_form_staging_identity(conn, op_id)? else {
        return Ok(false);
    };
    let receipt = crate::db::get_delete_receipt(conn, op_id).map_err(FilesError::Db)?;
    // Only the person who started the move, or an internal sweep using the
    // cleanup row's owner, may resolve it. A live receipt still belongs to its
    // own replay and must not be recovered behind its back.
    if !staged.user_id.is_empty() && staged.user_id != user_id {
        return Ok(false);
    }
    if let Some(r) = &receipt {
        if !r.user_id.is_empty() && r.user_id != user_id {
            return Ok(false);
        }
        if !r.expired() && !r.completed {
            return Ok(false);
        }
    }
    let drive_id = if staged.drive_id.is_empty() {
        receipt
            .as_ref()
            .map(|r| r.drive_id.clone())
            .unwrap_or_default()
    } else {
        staged.drive_id.clone()
    };
    let original_rel = if staged.path.is_empty() {
        receipt.as_ref().map(|r| r.path.clone()).unwrap_or_default()
    } else {
        staged.path.clone()
    };
    if drive_id.is_empty() || original_rel.is_empty() {
        return Ok(false);
    }
    let snapshot = receipt
        .as_ref()
        .map(|r| r.snapshot.clone())
        .filter(|s| s.source_identity().is_some() || !s.original_path.is_empty())
        .unwrap_or_else(|| staged.snapshot.clone());
    let entry = trash_form_staging(conn, op_id)?
        .filter(|entry| !entry.is_empty())
        .or_else(|| {
            receipt.as_ref().and_then(|r| {
                r.trash_path
                    .strip_prefix(&format!("{TRASH_API_ALIAS}/"))
                    .map(str::to_string)
            })
        })
        .unwrap_or_default();
    let (root, _) = photo_identity_conn(conn, &drive_id)?;
    let trash_path = format!("{TRASH_API_ALIAS}/{entry}");
    let mut landed =
        !entry.is_empty() && cleanup_entry_landed(conn, &drive_id, op_id, &root, &entry)?;
    if !landed
        && !entry.is_empty()
        && let Some(expected) = snapshot.source_identity()
        && let Some(disk) = trash_entry_disk_path(conn, &drive_id, &original_rel, &trash_path)?
    {
        // A read error is not proof the entry never landed. Keep the journal
        // for a later pass instead of rolling companions back to the live form.
        match std::fs::symlink_metadata(&disk) {
            Ok(meta) => landed = entry_identity(&meta) == expected,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(FilesError::Io(e)),
        }
    }
    if landed {
        // The landing was verified above against the owner recorded before the
        // move, so the repair can check identity only: hashing here would hold
        // the database mutex while the whole file is read.
        let mut identity_only = snapshot.clone();
        identity_only.source_hash = None;
        identity_only.source_size = None;
        match repair_trash_move_with_content(
            conn,
            &drive_id,
            &original_rel,
            &trash_path,
            op_id,
            &identity_only,
            None,
        ) {
            Ok(()) => {
                clear_pending_photo_cleanup(conn, op_id)?;
                crate::db::finish_delete_receipt(conn, op_id, &trash_path)
                    .map_err(FilesError::Db)?;
                clear_trash_form_staging(conn, op_id)?;
                return Ok(true);
            }
            Err(e) => {
                // The companions are still at the Trash entry. Clearing the
                // journal here would orphan them, so leave it for the next
                // sweep and report that this move is not settled yet.
                tracing::warn!(?e, op_id, "expired form move repair incomplete");
                return Ok(false);
            }
        }
    }
    // The document never left: move its staged companions back. Hold the
    // form's write lock, as the original delete did, so this cannot race a
    // submission that was waiting for the staging guard to clear.
    let canonical = canonical_rel(&original_rel)?;
    // A private form sits on disk under an opaque `.luna-` name. The form
    // helper resolves that name back to the logical one before asking whether
    // it is a form; checking the disk leaf here would skip every private form.
    let form = root.join(crate::private::disk_rel(&root, &canonical));
    let lock = crate::api::forms::form_write_lock(&form);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    let live_meta = match std::fs::symlink_metadata(&form) {
        Ok(meta) => Some(meta),
        // Only a missing document says the move never landed. An I/O or
        // permission error must not release the journal for its companions.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(FilesError::Io(e)),
    };
    if let Some(meta) = &live_meta {
        let identity_ok = snapshot
            .source_identity()
            .is_none_or(|expected| entry_identity(meta) == expected);
        // An in-place PUT keeps the identity but changes the bytes. Adopting
        // the staged companions then hands old answers to the new document.
        // Keep the journal instead: it is the only note of where they are.
        if !identity_ok || !staged_form_source_unchanged(&form, meta, &snapshot)? {
            tracing::warn!(op_id, "a staged form's path holds a different document");
            return Ok(false);
        }
    }
    if live_meta.is_some() && crate::api::forms::is_form_file(&form) {
        if let Some(sidecars) = trash_form_staging_sidecar_paths(conn, op_id)? {
            // Keep locating companions from the opaque disk path: a private
            // form's answers and uploads are named after that path, not after
            // the logical rel the receipt recorded.
            let fallback = trash_entry_disk_path(conn, &drive_id, &original_rel, &trash_path)?
                .unwrap_or_else(|| form.clone());
            let mut candidates = vec![
                (form.clone(), original_rel.clone()),
                (fallback.clone(), entry.clone()),
            ];
            // The staging row recorded the destination before either companion
            // moved, while the document is renamed last. A crash between a
            // companion move and the note that records it leaves the journal
            // pointing at the old path, so check the recorded destination on
            // its own instead of only through the document's landing.
            if !entry.is_empty() {
                let destination = trash_form_staging_destination(&root, &original_rel, &entry)?;
                if !candidates.iter().any(|(path, _)| path == &destination) {
                    candidates.push((destination, entry.clone()));
                }
            }
            let uploads_from = locate_form_sidecar(
                &root,
                sidecars.uploads_from.as_ref(),
                &candidates,
                &fallback,
                false,
            )?;
            let answers_from = locate_form_sidecar(
                &root,
                sidecars.answers_from.as_ref(),
                &candidates,
                &fallback,
                true,
            )?;
            // A crash can split the work: uploads may have moved while only
            // part of the SQLite family did. Recover each on its own; a file
            // already at the live path is left there by the movers below.
            // Any error keeps the journal so a later sweep can finish the
            // remaining pieces instead of losing their recorded endpoints.
            move_form_uploads(&root, &uploads_from, &form)?;
            let mut sources = trash_form_staging_answer_sources(conn, op_id)?;
            for (candidate, _) in &candidates {
                if !sources.contains(candidate) {
                    sources.push(candidate.clone());
                }
            }
            if !sources.contains(&answers_from) {
                sources.push(answers_from);
            }
            reconcile_form_answers(&root, &sources, &form)?;
        }
    }
    clear_trash_form_staging(conn, op_id)?;
    Ok(true)
}

pub fn clear_trash_form_staging(
    conn: &rusqlite::Connection,
    op_id: &str,
) -> Result<(), FilesError> {
    let exists = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'trash_form_staging'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(());
    }
    conn.execute(
        "DELETE FROM trash_form_staging WHERE op_id = ?1",
        rusqlite::params![op_id],
    )
    .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Every staged form move that still needs resolving, with the owner recorded
/// on its row. A staged form can be the only surviving note of an in-flight
/// delete: the cleanup row that first named it may settle while the receipt is
/// still inside its retry window. Sweeping this table on its own keeps that
/// later reconciliation reachable.
pub fn trash_form_staging_ops(
    conn: &rusqlite::Connection,
) -> Result<Vec<(String, String)>, FilesError> {
    let exists = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'trash_form_staging'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(Vec::new());
    }
    let mut stmt = conn
        .prepare("SELECT op_id, user_id FROM trash_form_staging")
        .map_err(|e| FilesError::Db(e.into()))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| FilesError::Db(e.into()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| FilesError::Db(e.into()))?;
    drop(stmt);
    Ok(rows)
}

/// The daemon-side recovery clock for staged form moves. A receipt owns a move
/// for its whole retry window, so a sweep before expiry cannot settle the row
/// and no later drive change is guaranteed to sweep again. The daemon arms this
/// at startup, so a journal left by a crash or a restart settles on its own
/// clock even when nobody opens a form or a page again.
static FORM_STAGING_DB: std::sync::OnceLock<std::sync::Arc<crate::Db>> = std::sync::OnceLock::new();

const FORM_STAGING_SWEEP_GAP: std::time::Duration = std::time::Duration::from_secs(60);

pub fn arm_form_staging_recovery(db: &std::sync::Arc<crate::Db>) {
    if FORM_STAGING_DB.set(db.clone()).is_err() {
        return;
    }
    crate::clock::every(FORM_STAGING_SWEEP_GAP, true, || {
        let Some(db) = FORM_STAGING_DB.get() else {
            return;
        };
        // The clock thread stays quick: only start a worker when a journal
        // actually needs resolving.
        let pending = db
            .lock()
            .ok()
            .and_then(|conn| trash_form_staging_ops(&conn).ok())
            .unwrap_or_default();
        if pending.is_empty() {
            return;
        }
        let db = db.clone();
        let spawned = std::thread::Builder::new()
            .name("luna-form-staging-sweep".into())
            .spawn(move || {
                let Ok(conn) = db.lock() else {
                    return;
                };
                for (op_id, user_id) in pending {
                    match reconcile_expired_form_staging(&conn, &op_id, &user_id) {
                        Ok(true) => tracing::info!(op_id, "recovered an expired form move"),
                        Ok(false) => {}
                        Err(e) => {
                            tracing::warn!(?e, op_id, "form staging needs another sweep");
                        }
                    }
                }
            });
        if let Err(e) = spawned {
            tracing::warn!(error = %e, "could not start the form staging sweep");
        }
    });
}

/// The two companions of a form document: its uploads folder and its answers
/// database, each named from the document at `form`.
fn form_sidecar_paths(
    root: &std::path::Path,
    form: &std::path::Path,
) -> (Option<PathBuf>, Option<PathBuf>) {
    (
        crate::api::forms::files_dir_for(root, form),
        crate::api::forms::responses_db_for(root, form),
    )
}

/// The files SQLite keeps for one answers database. An interrupted move can
/// leave the main file at one endpoint and its journal at another, so every
/// file has to be accounted for on its own.
const ANSWERS_DB_SUFFIXES: [&str; 5] = ["", "-journal", "-wal", "-shm", ".bak"];

/// The on-disk path of the Trash entry a staging row named as the companion
/// destination. The journal records that entry before either companion moves,
/// so recovery can look there while the document is still live: the document
/// is renamed last, and its absence proves nothing about staged sidecars.
fn trash_form_staging_destination(
    root: &Path,
    original_rel: &str,
    entry: &str,
) -> Result<PathBuf, FilesError> {
    let layout = crate::drives::layout::Layout::detect(root).ok_or_else(|| {
        FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "drive is not adopted",
        ))
    })?;
    let canonical = canonical_rel(original_rel)?;
    let real = real_rel(root, &canonical);
    let leaf = crate::private::disk_leaf(root, real.as_ref()).unwrap_or_else(|| entry.to_string());
    Ok(layout.trash_dir(root).join(leaf))
}

/// Where a companion still is. A journalled path can be empty because a crash
/// landed its rename before the journal update, so verify the note against the
/// disk before trusting it and fall back to the other candidates. An answers
/// endpoint counts as occupied when any of its SQLite files is there, not just
/// the main database: a replay has to find a half-moved family too. Only a
/// missing file says an endpoint is empty; a permission or I/O error keeps the
/// journal for a later sweep instead of looking like an absent companion.
fn locate_form_sidecar(
    root: &Path,
    recorded: Option<&PathBuf>,
    candidates: &[(PathBuf, String)],
    fallback: &Path,
    answers: bool,
) -> Result<PathBuf, FilesError> {
    let holds = |form: &Path| -> Result<bool, FilesError> {
        let (uploads, db) = form_sidecar_paths(root, form);
        if answers {
            let Some(db) = db else {
                return Ok(false);
            };
            for suffix in ANSWERS_DB_SUFFIXES {
                let mut side = db.clone().into_os_string();
                side.push(suffix);
                match std::fs::symlink_metadata(PathBuf::from(side)) {
                    Ok(_) => return Ok(true),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(FilesError::Io(e)),
                }
            }
            Ok(false)
        } else {
            let Some(uploads) = uploads else {
                return Ok(false);
            };
            match std::fs::symlink_metadata(uploads) {
                Ok(_) => Ok(true),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(e) => Err(FilesError::Io(e)),
            }
        }
    };
    if let Some(recorded) = recorded
        && holds(recorded)?
    {
        return Ok(recorded.clone());
    }
    for (form, _) in candidates {
        if holds(form)? {
            return Ok(form.clone());
        }
    }
    Ok(fallback.to_path_buf())
}

/// Move the uploads folder of a form on its own, so a crash between the two
/// companion moves leaves the answers where the journal says it is and a replay
/// can finish just the one still behind. A folder already at `to` with no
/// folder left at `from` is left in place: an earlier attempt may have completed
/// this half before it stopped. When both endpoints hold a folder, one may be
/// a fresh set of attachments written while the move was staged; neither can
/// be thrown away, so the caller keeps the journal and tries again later.
fn move_form_uploads(
    root: &std::path::Path,
    from: &std::path::Path,
    to: &std::path::Path,
) -> Result<(), FilesError> {
    if from == to {
        return Ok(());
    }
    let (Some(a), Some(b)) = (
        crate::api::forms::files_dir_for(root, from),
        crate::api::forms::files_dir_for(root, to),
    ) else {
        return Ok(());
    };
    match std::fs::symlink_metadata(&a) {
        Ok(_) => {}
        // A missing source means this half already landed, or never existed.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(FilesError::Io(e)),
    }
    match std::fs::symlink_metadata(&b) {
        Ok(_) => {
            return Err(FilesError::Io(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "form uploads are present at both the staged and the live path",
            )));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(FilesError::Io(e)),
    }
    rename_noreplace(&a, &b).map_err(FilesError::Io)?;
    Ok(())
}

/// Carry every SQLite file of a form's answers to `dest`, whichever journaled
/// endpoint still holds it. A crash between two files of one move can leave the
/// main database at the destination and a WAL or journal at the source; moving
/// the family from a single located source would strand the split files. A copy
/// already at the destination stays there, and a leftover at an earlier
/// candidate is dropped rather than allowed to replace it.
fn reconcile_form_answers(root: &Path, sources: &[PathBuf], dest: &Path) -> Result<(), FilesError> {
    let Some(target) = crate::api::forms::responses_db_for(root, dest) else {
        return Ok(());
    };
    for suffix in ANSWERS_DB_SUFFIXES {
        let mut to = target.clone().into_os_string();
        to.push(suffix);
        let to = PathBuf::from(to);
        for source in sources {
            let Some(db) = crate::api::forms::responses_db_for(root, source) else {
                continue;
            };
            let mut from = db.into_os_string();
            from.push(suffix);
            let from = PathBuf::from(from);
            if from == to {
                continue;
            }
            // Only a missing file says this endpoint has no copy. A read
            // error must keep the journal so a later sweep can retry it.
            match std::fs::symlink_metadata(&from) {
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(FilesError::Io(e)),
            }
            let landed = match std::fs::symlink_metadata(&to) {
                Ok(_) => true,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
                Err(e) => return Err(FilesError::Io(e)),
            };
            if landed {
                // This file already landed. A stale copy at an earlier
                // endpoint must not replace the one this move put in place.
                // If it cannot be removed, keep the journal too.
                std::fs::remove_file(&from).map_err(FilesError::Io)?;
                continue;
            }
            rename_noreplace(&from, &to).map_err(FilesError::Io)?;
        }
    }
    Ok(())
}

/// Remove companions left at the path a form just vacated. The caller holds
/// the form's write lock across staging and the document rename, so no
/// submission can write here while this runs; a replacement document at the
/// path owns its own companions and is left alone.
pub(crate) fn retire_raced_form_sidecars(root: &Path, form: &Path, _name: &str) {
    // A replacement document at this path owns its own companions; leave them.
    if std::fs::symlink_metadata(form).is_ok() {
        return;
    }
    if let Some(uploads) = crate::api::forms::files_dir_for(root, form) {
        let _ = std::fs::remove_dir_all(uploads);
    }
    if let Some(db) = crate::api::forms::responses_db_for(root, form) {
        crate::api::forms::store::remove_db_files(&db);
    }
}

/// As [`delete_to_trash_prefixed`], but calls `before_rename` with the exact
/// API-alias destination immediately before every rename attempt. A receipt
/// uses this so a crash leaves the name that was actually written: a collision
/// makes the move pick a suffixed entry, and the first candidate may belong to
/// an unrelated earlier delete. `op_id` names the separate staging record for
/// a form's companions so a collision cannot strand them under a candidate the
/// receipt has already moved past.
pub fn delete_to_trash_with_destination(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    prefix: Option<&str>,
    // True when a delete receipt names this destination and can repair its
    // bookkeeping on a replay. Without one, a failed bookkeeping step must
    // roll the move back so a retry starts from a coherent state.
    receipted: bool,
    op_id: Option<&str>,
    before_rename: impl FnMut(&str) -> Result<(), FilesError>,
) -> Result<String, FilesError> {
    delete_to_trash_with_destination_inner(
        conn,
        drive_id,
        rel,
        prefix,
        receipted,
        op_id,
        before_rename,
        false,
        None,
    )
    .map(|(trash, _)| trash)
}

/// As [`delete_to_trash`], but leaves the path's member and link grants in
/// place. Used when a MOVE/COPY may still refuse the path it just cleared:
/// the caller revokes the shares through [`finish_trash_move`] once the
/// replacement lands, or leaves them untouched when it restores from Trash.
pub fn delete_to_trash_deferring_revoke(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<String, FilesError> {
    delete_to_trash_deferring_revoke_captured(conn, drive_id, rel).map(|(trash, _)| trash)
}

/// As [`delete_to_trash_deferring_revoke`], but also returns the subject
/// ids captured before the rename. A caller that may replace the path
/// (a WebDAV overwrite) carries those ids through its own commit and
/// rollback: it revokes exactly them when the replaced entry stays in
/// Trash, and leaves them in place when it restores the entry. Revoking
/// by a stored or requested path spelling instead would miss a grant
/// stored under another valid casing or short-name alias of the entry.
pub(crate) fn delete_to_trash_deferring_revoke_captured(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<(String, CapturedTrashSubjects), FilesError> {
    delete_to_trash_with_destination_inner(
        conn,
        drive_id,
        rel,
        None,
        false,
        None,
        |_| Ok(()),
        true,
        None,
    )
}

/// Member and link subject rows captured, by id, while the item being
/// trashed still sits at its original path. Revocation by id later
/// reaches rows stored under a different casing (or another alias
/// spelling) of that path, and reaches only the rows that belonged to
/// the item that moved -- never a replacement's rows at the same path.
pub(crate) struct CapturedTrashSubjects {
    pub(crate) members: Vec<String>,
    pub(crate) links: Vec<String>,
}

impl CapturedTrashSubjects {
    pub(crate) fn empty() -> Self {
        CapturedTrashSubjects {
            members: Vec::new(),
            links: Vec::new(),
        }
    }
}

/// Whether `parent` contains `child` segment by segment under the
/// drive's name rules, so a subject stored in other capitals on a
/// case-insensitive drive still counts as under the trashed item.
fn path_contains_by_rules(parent: &str, child: &str, rules: &fsrules::FsRules) -> bool {
    let parent_segs: Vec<&str> = parent.split('/').filter(|s| !s.is_empty()).collect();
    let child_segs: Vec<&str> = child.split('/').filter(|s| !s.is_empty()).collect();
    if parent_segs.is_empty() || child_segs.len() < parent_segs.len() {
        return false;
    }
    parent_segs
        .iter()
        .zip(child_segs.iter())
        .all(|(p, c)| rules.name_key(p) == rules.name_key(c))
}

/// Whether this filesystem exposes short-name aliases: a second spelling
/// (the generated 8.3 name) resolving to the same entry, on a filesystem
/// with no hard links. `FsRules` marks that family (VFAT/FAT) with the
/// FAT file-size cap; POSIX filesystems and exFAT carry no short names,
/// and on them a matching device and inode under another name is a
/// separate hard link that stays in place when this path is trashed.
fn exposes_short_name_aliases(rules: &fsrules::FsRules) -> bool {
    rules.max_file.is_some()
}

/// The stored disk entry `rel` names: resolved without following a
/// symlink, then found by identity in its parent listing, so a kernel
/// alias spelling gives the stored entry name while a distinct hard
/// link name gives its own entry. `None` when either step fails.
fn stored_disk_entry(root: &Path, rel: &str) -> Option<PathBuf> {
    let validated = resolve_child_nofollow(root, rel).ok()?;
    stored_disk_path_for_validated(root, &validated)
}

/// The first `target_depth` segments of `subject`, if it has that many.
fn subject_prefix_at_depth(subject: &str, target_depth: usize) -> Option<String> {
    let subject_segs: Vec<&str> = subject
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    if subject_segs.len() < target_depth {
        return None;
    }
    Some(subject_segs[..target_depth].join("/"))
}

fn target_depth(target: &str) -> usize {
    target
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .count()
}

/// Whether the first segments of `subject` resolve (through the kernel,
/// without following a final symlink) to the very entry `target`
/// names. This is the identity check for alias spellings a listing
/// never shows, such as a VFAT short name: the short name and the
/// stored long name share one entry. Callers restrict it to
/// filesystems that expose short-name aliases
/// ([`exposes_short_name_aliases`]) or to a fold-equal spelling on a
/// case-insensitive drive. Same device and inode alone is not
/// enough: `fuseblk` rules also cover NTFS-3G, which supports
/// distinct hard link names, so a fold-equal name sharing the inode
/// can be a separate entry that survives this path being trashed.
/// The two paths must also name the same stored directory entry.
fn subject_resolves_under_target(root: &Path, subject: &str, target: &str) -> bool {
    let depth = target_depth(target);
    if depth == 0 {
        return false;
    }
    let Some(subject_prefix) = subject_prefix_at_depth(subject, depth) else {
        return false;
    };
    let (Some(subject_stored), Some(target_stored)) = (
        stored_disk_entry(root, &subject_prefix),
        stored_disk_entry(root, target),
    ) else {
        return false;
    };
    if subject_stored != target_stored {
        return false;
    }
    let (Ok(subject_meta), Ok(target_meta)) = (
        std::fs::symlink_metadata(&subject_stored),
        std::fs::symlink_metadata(&target_stored),
    ) else {
        return false;
    };
    !subject_meta.file_type().is_symlink()
        && !target_meta.file_type().is_symlink()
        && entry_identity(&subject_meta) == entry_identity(&target_meta)
}

/// Whether the prefix of `subject` at the target's depth resolves
/// live to a stored directory entry other than the target's own.
/// Such a subject names a different live folder that merely shares
/// the target's folded spelling, so the name-fold fallback in trash
/// capture must not take it. A prefix that does not resolve at all
/// proves nothing either way and is not distinct here.
fn subject_prefix_is_distinct_live_entry(root: &Path, subject: &str, target: &str) -> bool {
    let depth = target_depth(target);
    if depth == 0 {
        return false;
    }
    let Some(subject_prefix) = subject_prefix_at_depth(subject, depth) else {
        return false;
    };
    let (Some(subject_stored), Some(target_stored)) = (
        stored_disk_entry(root, &subject_prefix),
        stored_disk_entry(root, target),
    ) else {
        return false;
    };
    subject_stored != target_stored
}

/// Capture every path-subject row at or under the item at `trash_rel`,
/// while that item still exists at its original path. A subject stored
/// under a different casing matches through the stored spelling the
/// original resolves to, by identity first and then by listing: the
/// listing lookup alone is ASCII-only, so a delete through a
/// non-ASCII case alias must not leave the original spelled as
/// requested while the grant resolves to the stored spelling, nor
/// mistake that stored spelling for a distinct live entry. On a
/// case-insensitive drive a purely capital-insensitive comparison
/// covers subjects whose entry is not there to resolve, and a
/// subject naming the same entry through a short-name alias matches
/// by identity on a filesystem that exposes short names.
/// Whole-drive subjects and grants on parent folders are not
/// captured: they legitimately cover whatever later occupies the path.
fn capture_trash_subjects(
    conn: &rusqlite::Connection,
    drive_id: &str,
    root: &Path,
    trash_rel: &str,
) -> Result<CapturedTrashSubjects, FilesError> {
    let target = crate::access::normalize_subject_path(trash_rel);
    // Resolve the target by identity before the ASCII-only listing
    // lookup, so a delete through a non-ASCII case alias still keys
    // on the stored spelling. Whether the target resolved at all
    // gates the live-entry veto below: without it, a grant stored
    // under the stored spelling looks like a distinct live entry
    // next to a merely requested spelling of the same entry.
    let target_identity = resolve_stored_logical(root, &target);
    let target_actual = actual_logical_rel(root, &target);
    // A followed stored spelling last: a delete through a symlink
    // alias names the entry it points at, which is the entry the
    // trash move itself relocates through its followed resolution.
    let target_following = resolve_stored_logical_following(root, &target);
    let target_resolved =
        target_identity.is_some() || target_actual.is_some() || target_following.is_some();
    let stored = target_identity
        .or(target_actual)
        .or(target_following)
        .unwrap_or_else(|| target.clone());
    let rules = fsrules::rules_at(root);
    let is_captured = |raw_path: &str| -> bool {
        let subject = crate::access::normalize_subject_path(raw_path);
        if subject.is_empty() {
            return false;
        }
        if crate::access::path_contains(&stored, &subject) {
            return true;
        }
        // Resolve the grant by identity first, then by listing, the
        // same way as the target above.
        let subject_resolved =
            resolve_stored_logical(root, &subject).or_else(|| actual_logical_rel(root, &subject));
        if let Some(resolved) = &subject_resolved
            && crate::access::path_contains(&stored, resolved)
        {
            return true;
        }
        if (exposes_short_name_aliases(&rules)
            || (rules.case_insensitive && path_contains_by_rules(&stored, &subject, &rules)))
            && subject_resolves_under_target(root, &subject, &stored)
        {
            return true;
        }
        // A subject that resolves live to an entry outside the trashed
        // item is a different live entry, even when its name folds to the
        // stored path: never capture it by name fold. The folded fallback
        // below is only for subjects that do not resolve live at all --
        // and only when the target itself resolved, so a grant stored
        // under the stored spelling is not mistaken for that distinct
        // entry when the request spelling resolved to nothing.
        if target_resolved
            && let Some(resolved) = &subject_resolved
            && !crate::access::path_contains(&stored, resolved)
        {
            return false;
        }
        // The folded fallback also requires matching stored entries:
        // a subject whose prefix resolves live to a different stored
        // entry is a grant on that other folder, even when the
        // granted child itself is gone and cannot resolve.
        rules.case_insensitive
            && path_contains_by_rules(&stored, &subject, &rules)
            && !subject_prefix_is_distinct_live_entry(root, &subject, &stored)
    };
    // A failed listing must reach the caller before anything moves: a
    // partial capture would leave the uncaptured grants active on
    // whatever later occupies the path, with no ids left to revoke
    // them by. Callers capture before the rename, so propagating here
    // stops the delete while the item is still at its original path.
    let members = crate::db::list_all_access_members(conn)
        .map_err(FilesError::Db)?
        .into_iter()
        .filter(|row| {
            row.subject_kind == crate::access::KIND_PATH
                && row.drive_id == drive_id
                && is_captured(&row.path)
        })
        .map(|row| row.id)
        .collect();
    let links = crate::db::list_access_links(conn)
        .map_err(FilesError::Db)?
        .into_iter()
        .filter(|row| {
            row.subject_kind == crate::access::KIND_PATH
                && row.drive_id == drive_id
                && is_captured(&row.path)
        })
        .map(|row| row.id)
        .collect();
    Ok(CapturedTrashSubjects { members, links })
}

/// Revoke exactly the subjects captured before the move, by id.
pub(crate) fn revoke_captured_trash_subjects(
    conn: &rusqlite::Connection,
    captured: &CapturedTrashSubjects,
) -> Result<(), FilesError> {
    for id in &captured.members {
        crate::db::delete_access_member(conn, id).map_err(FilesError::Db)?;
    }
    for id in &captured.links {
        crate::db::delete_access_link(conn, id).map_err(FilesError::Db)?;
    }
    Ok(())
}

fn delete_to_trash_with_destination_inner(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    prefix: Option<&str>,
    receipted: bool,
    op_id: Option<&str>,
    mut before_rename: impl FnMut(&str) -> Result<(), FilesError>,
    defer_revoke: bool,
    expected_identity: Option<(u64, u64)>,
) -> Result<(String, CapturedTrashSubjects), FilesError> {
    let (root, path, trash_rel, prefix, name, _) =
        trash_move_parts(conn, drive_id, rel, prefix, expected_identity)?;
    // A caller that pinned the source entry refuses any replacement
    // this resolve found instead, before subjects are captured or
    // companions staged from whatever now stands at the path.
    check_expected_identity(&path, expected_identity)?;
    // Capture the item's subjects by id while it still exists at its
    // original path, so a grant or link stored under a different casing
    // can be found now. The same captured ids revoke on success (through
    // `finish_trash_move_inner`, never by the exact path spelling) and
    // when a failed rollback leaves the entry in Trash. A receipted
    // caller has already persisted this capture in its snapshot for a
    // replay; this copy revokes on the first attempt without one.
    let captured_subjects = capture_trash_subjects(conn, drive_id, &root, &trash_rel)?;
    // The delete endpoints (member, WebDAV and shared link) all reach this
    // helper. A form whose delete is still staged owns companions at an
    // earlier Trash candidate; moving the form or a folder holding it here
    // would leave those answers there, and expiry recovery clears the journal
    // once the original path is gone. The operation that owns the staging row
    // may retry its own form; every other delete must wait.
    if form_delete_staging_pending(conn, drive_id, &trash_rel, op_id)? {
        return Err(form_staging_busy());
    }
    // Hold the form's answers lock across staging and the document rename. A
    // submission that got the lock first finishes before its answers are
    // staged; one that arrives while we hold it blocks, then sees the document
    // gone and fails before writing. Without this, a submission could recreate
    // a fresh answers database in the window between staging and rename, and
    // retirement would delete answers from a delete that had already returned
    // success. The guard lives past retirement, which no longer re-locks.
    let form_lock = (receipted && crate::api::forms::is_form_path(&name))
        .then(|| crate::api::forms::form_write_lock(&path));
    let _form_guard = form_lock
        .as_ref()
        .map(|lock| lock.lock().unwrap_or_else(|p| p.into_inner()));
    let layout = crate::drives::layout::Layout::detect(&root).ok_or_else(|| {
        FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "drive is not adopted",
        ))
    })?;
    let trash = layout.trash_dir(&root);
    std::fs::create_dir_all(&trash).map_err(FilesError::Io)?;
    let private_leaf = crate::private::disk_leaf(&root, &trash_rel);
    let mut entry = format!("{prefix}-{name}");
    let mut n = 1;
    // A receipted delete stages a form's answers and uploads at the trash
    // entry *before* the rename frees the original path. An ordinary form
    // written there later resolves the deleted form's sidecar by name, so a
    // replay that finds the path occupied cannot recover it once both share
    // that path. Staging keeps the receipt's answers identifiable by its
    // entry whatever happens to the original name. The durable row, not an
    // in-memory variable, is the source of truth across retries.
    // No-replace moves into the trash: two concurrent deletes within the same
    // second each land on their own entry prefix instead of racing on an
    // exists() check and having rename(2) clobber the first entry.
    let _dest = loop {
        let dest = trash.join(private_leaf.as_deref().unwrap_or(&entry));
        let logical = format!("{}/{entry}", layout.trash_name());
        // An occupied destination is skipped before anything is written for
        // it: otherwise a collision could overwrite an earlier entry's
        // provenance with this file's facts.
        let taken = crate::private::item_at(&root, &logical).is_some()
            || std::fs::symlink_metadata(&dest).is_ok();
        if !taken {
            check_expected_identity(&path, expected_identity)?;
            // Provenance lands before the rename. From the moment the entry is
            // visible in Trash, admins can no longer mistake a private file
            // for one with no owner, even if the daemon stops here or a later
            // bookkeeping step fails.
            write_trash_meta(
                &root,
                &entry,
                &trash_meta_before_move(conn, drive_id, &trash_rel)?,
            )?;
            // A form's companions are staged at the trash entry before the
            // rename frees the original path. The journal records each
            // companion's own source: a crash after the uploads moved but
            // before the answers did leaves them at different endpoints, and a
            // retry must fetch only the one still behind.
            if receipted && crate::api::forms::is_form_path(&name) {
                let disk_at = |entry: &str| trash.join(private_leaf.as_deref().unwrap_or(entry));
                let recorded_pair =
                    op_id.and_then(|op| trash_form_staging_pair(conn, op).ok().flatten());
                let recorded_sidecars =
                    op_id.and_then(|op| trash_form_staging_sidecar_paths(conn, op).ok().flatten());
                // The companions can be at the live form, at an earlier trash
                // candidate, or split between the two. Check each on its own.
                let mut candidates = vec![(path.clone(), name.clone())];
                if let Some((from_entry, to_entry)) = &recorded_pair {
                    for candidate in [from_entry, to_entry] {
                        candidates.push((disk_at(candidate), candidate.clone()));
                    }
                }
                let locate = |answers: bool| -> Result<PathBuf, FilesError> {
                    let recorded = recorded_sidecars.as_ref().and_then(|sidecars| {
                        if answers {
                            sidecars.answers_from.as_ref()
                        } else {
                            sidecars.uploads_from.as_ref()
                        }
                    });
                    locate_form_sidecar(&root, recorded, &candidates, &path, answers)
                };
                let mut uploads_from = locate(false)?;
                let mut answers_from = locate(true)?;
                // Read the endpoints previous attempts left behind and add
                // every candidate for this attempt before the state note. That
                // note replaces the whole row, so the accumulated set has to be
                // part of the same write: a crash between it and a later note
                // would pair the new candidate with an empty replay history and
                // strand a WAL or journal at an earlier endpoint.
                let mut answer_sources = if let Some(op) = op_id {
                    trash_form_staging_answer_sources(conn, op)?
                } else {
                    Vec::new()
                };
                for (candidate, _) in &candidates {
                    if !answer_sources.contains(candidate) {
                        answer_sources.push(candidate.clone());
                    }
                }
                if !answer_sources.contains(&answers_from) {
                    answer_sources.push(answers_from.clone());
                }
                // Journal the candidate, both companion sources and every
                // answer endpoint in one write. The candidate is the companions'
                // destination, recorded before either move: expiry recovery can
                // then find them there even while the document is still live.
                // A retry can then resume from a crash at any point below
                // without losing a split SQLite file.
                if let Some(op) = op_id {
                    let source_entry = recorded_pair
                        .as_ref()
                        .map(|(from, _)| from.clone())
                        .unwrap_or_else(|| entry.clone());
                    note_trash_form_staging_state(
                        conn,
                        op,
                        drive_id,
                        &trash_rel,
                        &source_entry,
                        &entry,
                        Some(&uploads_from),
                        Some(&answers_from),
                        &answer_sources,
                    )?;
                }
                move_form_uploads(&root, &uploads_from, &dest)?;
                uploads_from = dest.clone();
                if let Some(op) = op_id {
                    note_trash_form_staging_sidecar_paths(
                        conn,
                        op,
                        Some(&uploads_from),
                        Some(&answers_from),
                    )?;
                }
                // Reconcile each SQLite file from its own endpoint. A crash
                // between two files of one move can split the family, and a
                // replay that moved the whole family from a single source
                // would leave a WAL or journal behind. The journaled source is
                // kept even when a collision advanced the candidate past it:
                // rebuilding the list from candidates would drop a split WAL
                // that still sits at the recorded source.
                reconcile_form_answers(&root, &answer_sources, &dest)?;
                answers_from = dest.clone();
                if let Some(op) = op_id {
                    note_trash_form_staging_sidecar_paths(
                        conn,
                        op,
                        Some(&uploads_from),
                        Some(&answers_from),
                    )?;
                }
            }
            // Persist the candidate just before the rename, after the
            // companions have been staged there. A replay then never records
            // a destination whose companions are still at an earlier entry.
            before_rename(&format!("{TRASH_API_ALIAS}/{entry}"))?;
            #[cfg(test)]
            if take_test_trash_final_check_removal(&path) {
                remove_test_entry(&path);
            }
            // Last identity check, immediately before the rename: a
            // replacement swapped in while companions staged above
            // must not be the entry this rename carries to Trash.
            check_expected_identity(&path, expected_identity)?;
            #[cfg(test)]
            if let Some(replacement) = take_test_trash_rename_swap(&path) {
                apply_test_entry_swap(&path, &replacement);
            }
            match rename_noreplace(&path, &dest) {
                Ok(()) => {
                    // The check above cannot see a replacement swapped
                    // in between it and the rename: the rename then
                    // carried that replacement to Trash, where the
                    // bookkeeping below would record it as the pinned
                    // entry. Verify the entry that actually landed
                    // before any bookkeeping runs, and put a
                    // mismatched entry back at the path it was taken
                    // from with a no-replace rename, refusing the
                    // pinned cleanup instead of trashing it.
                    if let Some(expected) = expected_identity
                        && !std::fs::symlink_metadata(&dest).is_ok_and(|meta| {
                            !meta.file_type().is_symlink() && entry_identity(&meta) == expected
                        })
                    {
                        match rename_noreplace(&dest, &path) {
                            Ok(()) => remove_trash_meta(&root, &entry),
                            Err(restore_error) => {
                                tracing::warn!(error = %restore_error, from = %dest.display(), to = %path.display(), "could not return a mismatched entry after a refused pinned trash move");
                            }
                        }
                        return Err(source_identity_error());
                    }
                    break dest;
                }
                Err(e)
                    if e.kind() == std::io::ErrorKind::AlreadyExists && private_leaf.is_none() => {}
                Err(e) => return Err(FilesError::Io(e)),
            }
        }
        entry = format!("{prefix}-{n}-{name}");
        n += 1;
    };
    // The entry is verified on disk by the rename above. Persist the landing
    // immediately, before any slower post-move work: a crash there would leave
    // the entry as the only proof, and a Trash purge could then erase it.
    if let Some(op) = op_id {
        note_pending_photo_cleanup_landed(conn, op)?;
    }
    if receipted && crate::api::forms::is_form_path(&name) {
        retire_raced_form_sidecars(&root, &path, &name);
    }
    // The document is gone and the race window is closed. Release before the
    // bookkeeping below, whose checked repath takes this same per-form lock.
    drop(_form_guard);
    if let Ok(dir) = std::fs::File::open(&trash) {
        let _ = dir.sync_all();
    }
    if let Some(parent) = path.parent()
        && let Ok(dir) = std::fs::File::open(parent)
    {
        let _ = dir.sync_all();
    }
    // `finish_trash_move` expects the API-alias path, not the bare entry name:
    // it strips the `.luna-trash/` prefix to find the entry it must book.
    let trash_path = format!("{TRASH_API_ALIAS}/{entry}");
    if let Err(e) = finish_trash_move_inner(
        conn,
        drive_id,
        &trash_rel,
        &trash_path,
        defer_revoke,
        Some(&captured_subjects),
    ) {
        if !receipted {
            // No receipt names this entry, so no replay can repair the records
            // a failed bookkeeping step left half-moved. Roll the file and the
            // records back together; the error still reaches the caller, but a
            // retry sees the original path and can try the whole move again.
            let trash_dest = trash.join(private_leaf.as_deref().unwrap_or(&entry));
            if let Err(rollback) = rollback_no_receipt_trash_move(
                conn,
                drive_id,
                &root,
                &path,
                &trash_rel,
                &trash_dest,
                &entry,
            ) {
                // The file stays in Trash with its provenance intact; the
                // original bookkeeping error still reaches the caller, and a
                // later repair can finish what the rollback could not.
                tracing::warn!(?rollback, entry, "no-receipt trash rollback incomplete");
                // Bookkeeping failed before revocation ran (or the caller's
                // deferred revocation was never recorded because this
                // function returns the error first), so the subject's grants
                // and share links are still active on the original path. The
                // document did not come back -- it is still at the trash
                // entry -- so revoke them now instead of leaving them for
                // whatever later occupies that path. A rollback that got the
                // document back (only its provenance delete failed) leaves
                // the grants exactly as a deferred caller expects. Revoke
                // by the ids captured while the item was still at its
                // original path: a subject stored under a different
                // casing is found there, and a replacement's subjects
                // at the same path are never touched.
                if std::fs::symlink_metadata(&trash_dest).is_ok()
                    && let Err(e) = revoke_captured_trash_subjects(conn, &captured_subjects)
                {
                    tracing::warn!(
                        error = ?e,
                        entry,
                        "could not revoke grants of an entry left in trash by a failed rollback"
                    );
                }
            }
        }
        // A receipted move keeps the rename: the incomplete receipt names this
        // exact entry, and a replay repairs the records before completing it.
        // Repair is scoped to the captured row, so a retry cannot apply it twice.
        return Err(e);
    }
    // Return the same API-alias path the receipt recorded (`trash_meta` keeps
    // the real entry name, shared by both forms since the alias only swaps the
    // dir prefix).
    Ok((trash_path, captured_subjects))
}

#[cfg(test)]
static TEST_TRASH_ROLLBACK_FAILURES: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashSet<String>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashSet::new()));

#[cfg(test)]
pub struct TrashRollbackFailureGuard(String);

#[cfg(test)]
impl Drop for TrashRollbackFailureGuard {
    fn drop(&mut self) {
        if let Ok(mut entries) = TEST_TRASH_ROLLBACK_FAILURES.lock() {
            entries.remove(&self.0);
        }
    }
}

/// Fail the form-sidecar half of a no-receipt rollback for `entry`.
#[cfg(test)]
pub fn fail_test_trash_rollback(entry: &str) -> TrashRollbackFailureGuard {
    TEST_TRASH_ROLLBACK_FAILURES
        .lock()
        .unwrap()
        .insert(entry.to_string());
    TrashRollbackFailureGuard(entry.to_string())
}

#[cfg(test)]
static TEST_TRASH_ROLLBACK_DOCUMENT_FAILURES: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashSet<String>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashSet::new()));

#[cfg(test)]
pub struct TrashRollbackDocumentFailureGuard(String);

#[cfg(test)]
impl Drop for TrashRollbackDocumentFailureGuard {
    fn drop(&mut self) {
        if let Ok(mut entries) = TEST_TRASH_ROLLBACK_DOCUMENT_FAILURES.lock() {
            entries.remove(&self.0);
        }
    }
}

/// Occupy the original path for `entry` so the document half of a no-receipt
/// rollback fails after its records have already moved back.
#[cfg(test)]
pub fn fail_test_trash_rollback_document(entry: &str) -> TrashRollbackDocumentFailureGuard {
    TEST_TRASH_ROLLBACK_DOCUMENT_FAILURES
        .lock()
        .unwrap()
        .insert(entry.to_string());
    TrashRollbackDocumentFailureGuard(entry.to_string())
}

/// Undo a trash rename whose bookkeeping failed and that has no receipt to
/// repair it. Records move back before the document, and the provenance row is
/// deleted last: until every step succeeds it still names the entry, its
/// original path and its private boundary, so a later repair can finish the
/// rollback instead of stranding form uploads or answers at the trash path.
fn rollback_no_receipt_trash_move(
    conn: &rusqlite::Connection,
    drive_id: &str,
    root: &Path,
    original: &Path,
    trash_rel: &str,
    dest: &Path,
    entry: &str,
) -> Result<(), FilesError> {
    let mut moved: Vec<&str> = Vec::new();
    let mut private_moved = false;
    let mut new_rel = None;
    // Only a row this move repathed is moved back. A row already at the
    // original path belongs to a replacement and stays put.
    if let Some(layout) = crate::drives::layout::Layout::detect(root) {
        let trash_name = format!("{}/{}", layout.trash_name(), entry);
        if crate::private::item_at(root, &trash_name).is_some()
            && crate::private::item_at(root, trash_rel).is_none()
        {
            crate::private::repath(root, &trash_name, trash_rel).map_err(FilesError::Db)?;
            moved.push("private row");
            private_moved = true;
        }
        new_rel = Some(trash_name);
    }
    // Form uploads and the answers sidecar follow the same naming rule in both
    // directions, so the checked mover with the paths swapped carries back
    // whatever the failed step had already moved. A failure here must not let
    // the document follow: its provenance stays for a later repair.
    #[cfg(test)]
    if TEST_TRASH_ROLLBACK_FAILURES.lock().unwrap().contains(entry) {
        tracing::warn!(
            ?moved,
            entry,
            "test rollback failure keeps trash provenance"
        );
        return Err(FilesError::Io(std::io::Error::other(
            "test trash rollback failure",
        )));
    }
    let name = trash_rel
        .rsplit('/')
        .next()
        .unwrap_or(trash_rel)
        .to_string();
    if let Err(e) =
        crate::api::forms::repath_form_files_named_checked(root, dest, entry, root, original, &name)
    {
        // The form mover compensates its own successful steps. The private row
        // moved before it must follow, or the document and its records end up
        // split across the two paths.
        if private_moved
            && let Some(trash_name) = new_rel.as_deref()
            && let Err(pe) = crate::private::repath(root, trash_rel, trash_name)
        {
            tracing::warn!(?pe, entry, "could not return the private row to trash");
        }
        return Err(FilesError::Io(e));
    }
    moved.push("form files");
    // The document goes back last. If a replacement took the original path,
    // no-replace leaves the landed entry and its records alone instead of
    // overwriting that replacement or splitting them across two paths. The
    // records already moved back must be compensated for, or the document and
    // its answers stay split across the two paths.
    #[cfg(test)]
    let forced = TEST_TRASH_ROLLBACK_DOCUMENT_FAILURES
        .lock()
        .unwrap()
        .contains(entry);
    #[cfg(not(test))]
    let forced = false;
    let document = if forced {
        Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "test document rollback failure",
        ))
    } else {
        crate::files::rename_noreplace(dest, original)
    };
    if let Err(document_error) = document {
        let mut undone: Vec<&str> = Vec::new();
        if let Err(e) = crate::api::forms::repath_form_files_named_checked(
            root, original, &name, root, dest, entry,
        ) {
            tracing::warn!(?e, entry, "could not return form files to trash");
        } else {
            undone.push("form files");
        }
        if private_moved
            && let Some(trash_name) = new_rel.as_deref()
            && let Err(e) = crate::private::repath(root, trash_rel, trash_name)
        {
            tracing::warn!(?e, entry, "could not return the private row to trash");
        } else if private_moved {
            undone.push("private row");
        }
        // Keep the provenance row: a later repair still knows this entry's
        // original path and private boundary while the document stays in Trash.
        tracing::warn!(
            ?undone,
            ?document_error,
            entry,
            "no-receipt rollback kept the document in trash"
        );
        return Err(FilesError::Io(document_error));
    }
    moved.push("document");
    // Only an entry that is genuinely back at its original path loses its
    // provenance. Keep the row on any earlier failure so repair can continue.
    let dconn = crate::drives::drive_db::open(root).map_err(files_error_from_drive_db)?;
    dconn
        .execute(
            "DELETE FROM trash_meta WHERE entry_name = ?1",
            rusqlite::params![entry],
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    note_write(conn, drive_id, trash_rel);
    tracing::debug!(?moved, "no-receipt trash move rolled back");
    Ok(())
}

/// Do the bookkeeping that follows a rename into Trash: private row, form
/// answers, provenance, grants and previews. Split out so a replay of a
/// receipt that stopped between the rename and the completion runs the exact
/// same repair *before* the receipt is marked complete. Safe to repeat: a
/// row already repathed is a no-op, and the trash-meta row is replaced.
pub fn finish_trash_move(
    conn: &rusqlite::Connection,
    drive_id: &str,
    original_rel: &str,
    trash_path: &str,
) -> Result<(), FilesError> {
    finish_trash_move_inner(conn, drive_id, original_rel, trash_path, false, None)
}

/// [`finish_trash_move`] with a flag to leave path grants in place. A
/// MOVE/COPY destination walk only *might* replace the entry; it must be able
/// to keep the shares if the operation fails and the entry comes back from
/// Trash. The caller revokes them itself once the replacement lands.
/// `captured` holds the subject ids captured before the rename: when it is
/// present, success revokes exactly those rows, so a grant stored under a
/// different casing dies here instead of surviving for a replacement.
fn finish_trash_move_inner(
    conn: &rusqlite::Connection,
    drive_id: &str,
    original_rel: &str,
    trash_path: &str,
    defer_revoke: bool,
    captured: Option<&CapturedTrashSubjects>,
) -> Result<(), FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let layout = crate::drives::layout::Layout::detect(&root).ok_or_else(|| {
        FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "drive is not adopted",
        ))
    })?;
    let entry = trash_path
        .strip_prefix(&format!("{TRASH_API_ALIAS}/"))
        .filter(|entry| !entry.is_empty() && !entry.contains('/'))
        .ok_or_else(|| {
            FilesError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "invalid trash entry",
            ))
        })?;
    let trash_rel = real_rel(&root, &canonical_rel(original_rel)?).into_owned();
    let trash_rel = trash_rel.trim().trim_matches('/').to_string();
    let new_rel = format!("{}/{}", layout.trash_name(), entry);
    let private_leaf = crate::private::disk_leaf(&root, &trash_rel);
    let name = trash_rel
        .rsplit('/')
        .next()
        .unwrap_or(&trash_rel)
        .to_string();
    let from = root.join(crate::private::disk_rel(&root, &trash_rel));
    let dest = layout
        .trash_dir(&root)
        .join(private_leaf.as_deref().unwrap_or(entry));
    let was_dir = std::fs::symlink_metadata(&dest)
        .map(|m| m.is_dir())
        .unwrap_or(false);

    // The boundary this item sat under (or was) BEFORE its row moves into the
    // trash namespace. An earlier interrupted attempt may already have moved
    // a private item's row, so check both places before falling back to the
    // containing folder's boundary.
    let provenance = crate::private::item_at(&root, &trash_rel)
        .map(|item| crate::private::Boundary {
            path: trash_rel.clone(),
            owner: item.owner,
        })
        .or_else(|| {
            // The row has already moved, but the boundary it came from was
            // the original path — grants were made against that name.
            crate::private::item_at(&root, &new_rel).map(|item| crate::private::Boundary {
                path: trash_rel.clone(),
                owner: item.owner,
            })
        })
        .or_else(|| crate::private::boundary_for(&root, &trash_rel));
    if let Err(e) = crate::private::repath(&root, &trash_rel, &new_rel) {
        return Err(FilesError::Db(e));
    }
    crate::api::forms::repath_form_files_named_checked(&root, &from, &name, &root, &dest, entry)
        .map_err(FilesError::Io)?;
    #[cfg(test)]
    if TEST_TRASH_BOOKKEEPING_FAILURES
        .lock()
        .ok()
        .is_some_and(|entries| entries.contains(entry))
    {
        return Err(FilesError::Io(std::io::Error::other(
            "test trash bookkeeping failure",
        )));
    }
    // Record where it came from AND the private boundary it sat under at
    // delete time — the boundary row itself may move or disappear later,
    // but the entry's confidentiality must not depend on that.
    write_trash_meta(
        &root,
        entry,
        &TrashMeta {
            original_path: trash_rel.clone(),
            private_owner: provenance
                .as_ref()
                .map(|b| b.owner.clone())
                .unwrap_or_default(),
            private_path: provenance.map(|b| b.path).unwrap_or_default(),
        },
    )?;
    // Trash is a revoke, not a move: grants on the trashed subject die here
    // and restoring the file never brings them back. A deferred call leaves
    // them until the caller knows the replacement really landed. With a
    // pre-rename capture, revoke exactly those ids (plus the recents the
    // by-path revoke used to drop), never whatever spelling lookup finds
    // now: a grant stored in other capitals must die with this move, and a
    // replacement's grants at the same path must not.
    if !defer_revoke {
        match captured {
            Some(captured) => {
                let _ = crate::files::recents::drop_under(conn, drive_id, &trash_rel);
                revoke_captured_trash_subjects(conn, captured)?;
            }
            None => {
                crate::access::drop_subjects_under(conn, drive_id, &trash_rel)
                    .map_err(FilesError::Db)?;
            }
        }
    }
    note_write(conn, drive_id, &trash_rel);
    // Photo previews are keyed by the path the item just left. Left behind,
    // they keep serving a deleted picture (including one from a private
    // folder that no longer exists) at its old URL.
    if was_dir {
        crate::photos::remove_previews_under(&root, drive_id, &trash_rel);
    } else {
        crate::photos::remove_previews(&root, drive_id, &trash_rel);
    }
    Ok(())
}

#[cfg(test)]
static TEST_PHOTO_CLEANUP_FAILURES: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashSet<String>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashSet::new()));

#[cfg(test)]
pub struct PhotoCleanupFailureGuard(String);

#[cfg(test)]
impl Drop for PhotoCleanupFailureGuard {
    fn drop(&mut self) {
        if let Ok(mut paths) = TEST_PHOTO_CLEANUP_FAILURES.lock() {
            paths.remove(&self.0);
        }
    }
}

/// Fail the photo/album cleanup for `rel`, scoped to one test.
#[cfg(test)]
pub fn fail_test_photo_cleanup(rel: &str) -> PhotoCleanupFailureGuard {
    TEST_PHOTO_CLEANUP_FAILURES
        .lock()
        .unwrap()
        .insert(rel.to_string());
    PhotoCleanupFailureGuard(rel.to_string())
}

/// Remove the index row, favorites, album refs and previews after a move into
/// Trash. Every step is checked: a receipt may only be completed once this
/// succeeds, so a failure leaves it incomplete for a replay to retry. Album
/// homes can be on other mounted drives, hence the per-mount pass.
pub fn cleanup_photo_after_move(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    was_dir: bool,
) -> Result<(), FilesError> {
    #[cfg(test)]
    if TEST_PHOTO_CLEANUP_FAILURES.lock().unwrap().contains(rel) {
        return Err(FilesError::Io(std::io::Error::other(
            "test photo cleanup failure",
        )));
    }
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let checked = |e: anyhow::Error| FilesError::Io(std::io::Error::other(e.to_string()));
    crate::photos::remove_indexed_path(&root, drive_id, rel).map_err(checked)?;
    let tracked = album_ref_homes(conn, drive_id, rel)?;
    let homes: Vec<(String, PathBuf)> = crate::db::list_drives(conn)
        .map_err(FilesError::Db)?
        .into_iter()
        .filter(|d| d.state == "as_is" && !d.mount_point.is_empty())
        .map(|d| (d.id, PathBuf::from(d.mount_point)))
        .collect();
    for (home_id, home) in homes {
        // Only homes that actually hold a ref for this path take part. An
        // unrelated unplugged drive must not turn a landed, receipted delete
        // into a failure it cannot repair by replay.
        if !tracked.is_empty() && !tracked.contains(&home_id) && home != root {
            continue;
        }
        if crate::drives::drive_db::open(&home).is_err() {
            continue;
        }
        crate::photos::purge_album_item_refs_on_home(&home, drive_id, rel).map_err(checked)?;
        // The home record outlives the last membership only as a hint for
        // replay. Once the membership is gone, drop it: an unplugged drive
        // that is no longer an album home must not block a later delete.
        retire_album_ref_home_if_unused(conn, &home_id, drive_id, rel)?;
    }
    if was_dir {
        crate::photos::remove_previews_under(&root, drive_id, rel);
    } else {
        crate::photos::remove_previews(&root, drive_id, rel);
    }
    Ok(())
}

const PHOTO_CLEANUP_OWNERS_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS photo_cleanup_owners (
     op_id TEXT PRIMARY KEY,
     generation TEXT NOT NULL,
     favorites TEXT NOT NULL,
     album_items TEXT NOT NULL
 )";

/// Album homes known to hold refs for a path, independent of whether a home is
/// mounted now. Only homes that actually hold a ref are recorded, so an
/// unrelated unplugged drive cannot hold a receipt hostage.
const PHOTO_ALBUM_REF_HOMES_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS photo_album_ref_homes (
     drive_id TEXT NOT NULL,
     path TEXT NOT NULL,
     home_drive TEXT NOT NULL,
     PRIMARY KEY (drive_id, path, home_drive)
  )";

pub fn note_album_ref_home(
    conn: &rusqlite::Connection,
    drive_id: &str,
    path: &str,
    home_drive: &str,
) -> Result<(), FilesError> {
    conn.execute_batch(PHOTO_ALBUM_REF_HOMES_SCHEMA)
        .map_err(|e| FilesError::Db(e.into()))?;
    conn.execute(
        "INSERT OR IGNORE INTO photo_album_ref_homes (drive_id, path, home_drive)
         VALUES (?1, ?2, ?3)",
        rusqlite::params![drive_id, path, home_drive],
    )
    .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Carry the host index's home note to the new path as well. The source drive
/// keeps its own copy, but delete snapshots read this one: leaving it behind
/// would record a home that no longer owns a membership here.
pub fn rename_album_ref_home(
    conn: &rusqlite::Connection,
    drive_id: &str,
    from: &str,
    to: &str,
    home_drive: &str,
) -> Result<(), FilesError> {
    let exists = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'photo_album_ref_homes'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(());
    }
    conn.execute(
        "UPDATE photo_album_ref_homes SET path = ?1
         WHERE drive_id = ?2 AND path = ?3 AND home_drive = ?4",
        rusqlite::params![to, drive_id, from, home_drive],
    )
    .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

fn album_ref_homes(
    conn: &rusqlite::Connection,
    drive_id: &str,
    path: &str,
) -> Result<Vec<String>, FilesError> {
    let exists = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'photo_album_ref_homes'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(Vec::new());
    }
    let mut stmt = conn
        .prepare("SELECT home_drive FROM photo_album_ref_homes WHERE drive_id = ?1 AND path = ?2")
        .map_err(|e| FilesError::Db(e.into()))?;
    let rows = stmt
        .query_map(rusqlite::params![drive_id, path], |row| row.get(0))
        .map_err(|e| FilesError::Db(e.into()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(rows)
}

/// Cleanup that outlives the client's operation-id window. The receipt payload
/// is cleared at expiry, but a home that was away then still owns a membership
/// from the deleted generation; this row keeps that work replayable.
const PENDING_PHOTO_CLEANUPS_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS pending_photo_cleanups (
     op_id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     drive_id TEXT NOT NULL,
     path TEXT NOT NULL,
     trash_path TEXT NOT NULL DEFAULT '',
     move_landed INTEGER NOT NULL DEFAULT 0
  )";

fn ensure_pending_cleanup_trash_path(conn: &rusqlite::Connection) -> Result<(), FilesError> {
    conn.execute_batch(PENDING_PHOTO_CLEANUPS_SCHEMA)
        .map_err(|e| FilesError::Db(e.into()))?;
    for column in ["trash_path", "move_landed"] {
        let has: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('pending_photo_cleanups') WHERE name = ?1",
                rusqlite::params![column],
                |row| row.get(0),
            )
            .map_err(|e| FilesError::Db(e.into()))?;
        if has == 0 {
            let definition = if column == "trash_path" {
                "TEXT NOT NULL DEFAULT ''"
            } else {
                "INTEGER NOT NULL DEFAULT 0"
            };
            conn.execute_batch(&format!(
                "ALTER TABLE pending_photo_cleanups ADD COLUMN {column} {definition}"
            ))
            .map_err(|e| FilesError::Db(e.into()))?;
        }
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct PendingPhotoCleanup {
    pub op_id: String,
    pub user_id: String,
    pub drive_id: String,
    pub path: String,
    pub trash_path: String,
    /// The rename actually landed. Kept on disk so emptying Trash before the
    /// album drive returns cannot make replay doubt a completed move.
    pub move_landed: bool,
}

/// Record the cleanup intent before the rename is attempted. The receipt's
/// payload disappears at expiry; this row is what lets a returned home finish
/// its work without the client still holding an operation id.
pub fn note_pending_photo_cleanup(
    conn: &rusqlite::Connection,
    op_id: &str,
    user_id: &str,
    drive_id: &str,
    path: &str,
) -> Result<(), FilesError> {
    ensure_pending_cleanup_trash_path(conn)?;
    conn.execute(
        "INSERT OR REPLACE INTO pending_photo_cleanups (op_id, user_id, drive_id, path)
         VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![op_id, user_id, drive_id, path],
    )
    .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Name the trash entry a pending cleanup belongs to, as soon as the rename
/// candidate is known. Replay checks that this entry actually landed before it
/// strips any metadata: an intent left by a failed rename must not be taken for
/// a completed move.
pub fn note_pending_photo_cleanup_entry(
    conn: &rusqlite::Connection,
    op_id: &str,
    trash_path: &str,
) -> Result<(), FilesError> {
    ensure_pending_cleanup_trash_path(conn)?;
    conn.execute(
        "UPDATE pending_photo_cleanups SET trash_path = ?1 WHERE op_id = ?2",
        rusqlite::params![trash_path, op_id],
    )
    .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Persist that the Trash rename landed, as soon as it does. A later purge of
/// the entry removes the proof we used to read from disk, but the cleanup is
/// still owed to the receipt and must not be skipped or counted as settled.
pub fn note_pending_photo_cleanup_landed(
    conn: &rusqlite::Connection,
    op_id: &str,
) -> Result<(), FilesError> {
    ensure_pending_cleanup_trash_path(conn)?;
    conn.execute(
        "UPDATE pending_photo_cleanups SET move_landed = 1 WHERE op_id = ?1",
        rusqlite::params![op_id],
    )
    .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Whether the Trash entry still is the file this cleanup recorded before the
/// move. A collision can leave an unrelated file at the entry a receipt named;
/// a matching path alone must never certify that this delete landed.
fn cleanup_entry_landed(
    conn: &rusqlite::Connection,
    drive_id: &str,
    op_id: &str,
    root: &Path,
    entry: &str,
) -> Result<bool, FilesError> {
    let Some(owner) = photo_cleanup_owner(conn, drive_id, op_id)? else {
        return Ok(false);
    };
    let Some(layout) = crate::drives::layout::Layout::detect(root) else {
        return Ok(false);
    };
    let logical_entry = format!("{}/{}", layout.trash_name(), entry);
    let leaf = crate::private::disk_leaf(root, &logical_entry).unwrap_or_else(|| entry.to_string());
    Ok(std::fs::symlink_metadata(layout.trash_dir(root).join(leaf))
        .ok()
        .is_some_and(|meta| {
            moved_entry_identity(&entry_generation(&meta))
                == moved_entry_identity(&owner.generation)
        }))
}

/// Operations whose pending cleanup or incomplete receipt names this Trash
/// entry. The normal rename marks a cleanup landed before the slower
/// bookkeeping finishes, and the photo sweep may clear that row while the
/// receipt is still incomplete. The receipt itself is the authority for an
/// unsettled move, so select it directly instead of relying on a pending row
/// or on the cleanup's landing flag.
fn purge_receipt_ops(
    conn: &rusqlite::Connection,
    drive_id: &str,
    entry: &str,
) -> Result<Vec<String>, FilesError> {
    let exists = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'pending_photo_cleanups'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(Vec::new());
    }
    ensure_pending_cleanup_trash_path(conn)?;
    let recorded = format!("{TRASH_API_ALIAS}/{entry}");
    let mut ops = Vec::<String>::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT op_id FROM pending_photo_cleanups
                 WHERE drive_id = ?1 AND trash_path = ?2",
            )
            .map_err(|e| FilesError::Db(e.into()))?;
        ops.extend(
            stmt.query_map(rusqlite::params![drive_id, recorded], |row| {
                row.get::<_, String>(0)
            })
            .map_err(|e| FilesError::Db(e.into()))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| FilesError::Db(e.into()))?,
        );
        drop(stmt);
    }
    {
        let mut stmt = conn
            .prepare(
                "SELECT op_id FROM delete_receipts
                 WHERE drive_id = ?1 AND trash_path = ?2 AND completed = 0",
            )
            .map_err(|e| FilesError::Db(e.into()))?;
        ops.extend(
            stmt.query_map(rusqlite::params![drive_id, recorded], |row| {
                row.get::<_, String>(0)
            })
            .map_err(|e| FilesError::Db(e.into()))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| FilesError::Db(e.into()))?,
        );
        drop(stmt);
    }
    ops.sort();
    ops.dedup();
    Ok(ops)
}

/// Whether destroying this Trash entry would lose the only proof an
/// incomplete receipt still needs. Empty Trash used to hash every regular
/// file before removing anything, so one unreadable entry blocked the whole
/// operation even when no receipt needed its bytes. Only a verified landing
/// with a content snapshot needs the hash; the note taken under the lock
/// rechecks the same facts before it uses the proof.
pub fn purge_needs_content(
    conn: &rusqlite::Connection,
    drive_id: &str,
    trash_rel: &str,
) -> Result<bool, FilesError> {
    let canonical = canonical_rel(trash_rel)?;
    let Some(entry) = canonical.strip_prefix(&format!("{TRASH_API_ALIAS}/")) else {
        return Ok(false);
    };
    if entry.is_empty() || entry.contains('/') {
        return Ok(false);
    }
    let recorded = format!("{TRASH_API_ALIAS}/{entry}");
    let ops = purge_receipt_ops(conn, drive_id, entry)?;
    if ops.is_empty() {
        return Ok(false);
    }
    let (root, _) = photo_identity_conn(conn, drive_id)?;
    for op in ops {
        if !cleanup_entry_landed(conn, drive_id, &op, &root, entry)? {
            continue;
        }
        let Some(receipt) = crate::db::get_delete_receipt(conn, &op).map_err(FilesError::Db)?
        else {
            continue;
        };
        if receipt.completed
            || receipt.expired()
            || receipt.drive_id != drive_id
            || receipt.trash_path != recorded
        {
            continue;
        }
        let Some(expected) = receipt.snapshot.source_identity() else {
            continue;
        };
        if receipt.snapshot.source_content().is_none() {
            continue;
        }
        let Some(path) = trash_entry_disk_path(conn, drive_id, &receipt.path, &recorded)? else {
            continue;
        };
        if std::fs::symlink_metadata(&path).is_ok_and(|meta| entry_identity(&meta) == expected) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// A purge destroys the on-disk proof that a delete landed. Before an entry
/// goes, record the landing for every pending cleanup that names it: a crash
/// after the rename but before the delete's own bookkeeping leaves the Trash
/// entry as the only witness, and emptying Trash must not turn the move back
/// into a doubtful one. Only an entry verified against the owner recorded
/// before the move counts: a collision can put an unrelated file at that path.
/// A verified landing that cannot be written is reported so the caller keeps
/// the entry as proof instead of destroying it. The receipt is settled here as
/// well, while its snapshot can still be matched against the entry: otherwise
/// a later probe would see no on-disk entry and keep reporting a landed move as
/// incomplete.
pub fn note_landed_cleanups_for_purge(
    conn: &rusqlite::Connection,
    drive_id: &str,
    trash_rel: &str,
    content: Option<&SourceContent>,
) -> Result<(), FilesError> {
    // Only a whole top-level entry can be a receipt destination; a child
    // inside a trashed folder never names one.
    let canonical = canonical_rel(trash_rel)?;
    let Some(entry) = canonical.strip_prefix(&format!("{TRASH_API_ALIAS}/")) else {
        return Ok(());
    };
    if entry.is_empty() || entry.contains('/') {
        return Ok(());
    }
    let recorded = format!("{TRASH_API_ALIAS}/{entry}");
    let ops = purge_receipt_ops(conn, drive_id, entry)?;
    if ops.is_empty() {
        return Ok(());
    }
    let (root, _) = photo_identity_conn(conn, drive_id)?;
    for op in ops {
        if !cleanup_entry_landed(conn, drive_id, &op, &root, entry)? {
            continue;
        }
        // Settle the receipt before the entry disappears. Reconciliation
        // needs the entry to match its snapshot; once the purge removes it,
        // every later probe would answer that this landed move is unfinished.
        // An expired receipt has no payload left to verify and only its
        // pending cleanup survives, so it needs no settlement here. Marking
        // the cleanup landed comes last: a failed repair must leave the row
        // selectable for the next attempt while the entry is still there.
        if let Some(receipt) = crate::db::get_delete_receipt(conn, &op).map_err(FilesError::Db)?
            && !receipt.completed
            && !receipt.expired()
            && receipt.drive_id == drive_id
            && receipt.trash_path == recorded
        {
            // The proof was hashed before the database lock was taken. Passing
            // None here would hash the whole file again while every other
            // database request waits for this mutex.
            repair_trash_move_with_content(
                conn,
                drive_id,
                &receipt.path,
                &recorded,
                &op,
                &receipt.snapshot,
                content,
            )?;
            clear_trash_form_staging(conn, &op)?;
            crate::db::finish_delete_receipt(conn, &op, &recorded).map_err(FilesError::Db)?;
        }
        note_pending_photo_cleanup_landed(conn, &op)?;
    }
    Ok(())
}

pub fn pending_photo_cleanup(
    conn: &rusqlite::Connection,
    op_id: &str,
) -> Result<Option<PendingPhotoCleanup>, FilesError> {
    use rusqlite::OptionalExtension;
    let exists = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'pending_photo_cleanups'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(None);
    }
    ensure_pending_cleanup_trash_path(conn)?;
    let row = conn
        .query_row(
            "SELECT op_id, user_id, drive_id, path, trash_path, move_landed FROM pending_photo_cleanups WHERE op_id = ?1",
            rusqlite::params![op_id],
            |row| {
                Ok(PendingPhotoCleanup {
                    op_id: row.get(0)?,
                    user_id: row.get(1)?,
                    drive_id: row.get(2)?,
                    path: row.get(3)?,
                    trash_path: row.get(4)?,
                    move_landed: row.get::<_, i64>(5)? != 0,
                })
            },
        )
        .optional()
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(row)
}

pub fn clear_pending_photo_cleanup(
    conn: &rusqlite::Connection,
    op_id: &str,
) -> Result<(), FilesError> {
    // The table is created lazily by `note_pending_photo_cleanup`. A replay of
    // a receipt from another process, or one written before this code shipped,
    // can reach here on a database that never held a pending row: clearing
    // nothing must succeed so the receipt can still complete.
    let exists = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'pending_photo_cleanups'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(());
    }
    conn.execute(
        "DELETE FROM pending_photo_cleanups WHERE op_id = ?1",
        rusqlite::params![op_id],
    )
    .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct OwnedFavorite {
    user_id: String,
    created_at: i64,
    /// Unique id of the membership row, so a remove-and-add in the same second
    /// does not recreate the tuple a receipt replay is about to delete.
    #[serde(default)]
    membership_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct OwnedAlbumRef {
    album_id: String,
    drive_id: String,
    added_at: i64,
    #[serde(default)]
    membership_id: String,
    /// Drive whose SQLite holds this album row. Album items may point at a
    /// photo on another drive, so the home is not `drive_id`.
    #[serde(default)]
    home_drive: String,
    /// On-disk generation the membership belonged to. A membership a
    /// replacement earns later carries a different generation, so a delayed
    /// replay must not purge it while cleaning the deleted generation.
    #[serde(default)]
    generation: String,
    /// Where the membership still sits when a rename was deferred while its
    /// album home was away. Empty when the membership is at the deleted path.
    #[serde(default)]
    path: String,
}

/// Membership rows carry a unique id so replay can tell the original row from
/// a same-second re-add by the same person. They also carry the on-disk
/// generation of the photo they were added for: when an album home was away at
/// delete time, replay can purge the deleted generation without taking a
/// replacement's membership with it. Added here rather than in the base schema
/// because only photo cleanup needs the distinction.
pub fn ensure_membership_ids(dconn: &rusqlite::Connection) -> Result<(), FilesError> {
    for (table, column) in [
        ("favorites", "membership_id"),
        ("album_items", "membership_id"),
        ("album_items", "generation"),
    ] {
        let has = dconn
            .query_row(
                &format!(
                    "SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name = '{column}'"
                ),
                [],
                |row| row.get::<_, i64>(0),
            )
            .map(|n| n > 0)
            .unwrap_or(false);
        if !has {
            dconn
                .execute_batch(&format!(
                    "ALTER TABLE {table} ADD COLUMN {column} TEXT NOT NULL DEFAULT ''"
                ))
                .map_err(|e| FilesError::Db(e.into()))?;
        }
    }
    // Which album homes actually hold refs for a path on this drive. A rename
    // consults this instead of guessing from the photo's own database; an
    // offline home at receipt time is known because the row was written when
    // the item was added.
    dconn
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS photo_album_ref_homes (
                 path TEXT NOT NULL,
                 home_drive TEXT NOT NULL,
                 home_root TEXT NOT NULL,
                 album_id TEXT NOT NULL DEFAULT '',
                 generation TEXT NOT NULL DEFAULT '',
                 PRIMARY KEY (path, home_drive, album_id)
             )",
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Remember where an album item for `path` lives, so a later verified rename
/// can update the membership and its cover in the same home. `home_root` is the
/// album home's mount point; an empty one means the home is not mounted now.
pub fn note_album_ref_home_root(
    dconn: &rusqlite::Connection,
    path: &str,
    home_drive: &str,
    home_root: &str,
    album_id: &str,
    generation: &str,
) -> Result<(), FilesError> {
    ensure_membership_ids(dconn)?;
    dconn
        .execute(
            "INSERT INTO photo_album_ref_homes (path, home_drive, home_root, album_id, generation)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(path, home_drive, album_id) DO UPDATE SET
                 home_root = excluded.home_root, generation = excluded.generation",
            rusqlite::params![path, home_drive, home_root, album_id, generation],
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Distinct album homes holding refs for `path`, as `(home_drive, home_root)`.
pub fn album_ref_home_roots(
    dconn: &rusqlite::Connection,
    path: &str,
) -> Result<Vec<(String, String)>, FilesError> {
    let mut stmt = dconn
        .prepare("SELECT DISTINCT home_drive, home_root FROM photo_album_ref_homes WHERE path = ?1")
        .map_err(|e| FilesError::Db(e.into()))?;
    let rows = stmt
        .query_map(rusqlite::params![path], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .map_err(|e| FilesError::Db(e.into()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(rows)
}

/// Album homes for `path` with the membership generation each recorded when
/// the ref was added. A deferred rename must scope its replay to that
/// generation: a replacement added at the old path meanwhile is not ours to
/// move.
pub fn album_ref_home_roots_with_generation(
    dconn: &rusqlite::Connection,
    path: &str,
) -> Result<Vec<(String, String, String)>, FilesError> {
    let mut stmt = dconn
        .prepare(
            "SELECT DISTINCT home_drive, home_root, generation
             FROM photo_album_ref_homes WHERE path = ?1",
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    let rows = stmt
        .query_map(rusqlite::params![path], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .map_err(|e| FilesError::Db(e.into()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(rows)
}

/// Carry one recorded home of a renamed path over to its new name, with the
/// generation of the file now at that path. Homes whose membership update
/// failed are deliberately left at the old path for a later replay.
pub fn rename_album_ref_home_root(
    dconn: &rusqlite::Connection,
    from: &str,
    to: &str,
    generation: &str,
    home_drive: &str,
) -> Result<(), FilesError> {
    dconn
        .execute(
            "UPDATE photo_album_ref_homes SET path = ?1, generation = ?2
             WHERE path = ?3 AND home_drive = ?4",
            rusqlite::params![to, generation, from, home_drive],
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Carry every recorded home of a renamed path over to its new name.
pub fn rename_album_ref_home_roots(
    dconn: &rusqlite::Connection,
    from: &str,
    to: &str,
    generation: &str,
) -> Result<(), FilesError> {
    dconn
        .execute(
            "UPDATE photo_album_ref_homes SET path = ?1, generation = ?2 WHERE path = ?3",
            rusqlite::params![to, generation, from],
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Drop the recorded homes when the old path's memberships were removed.
pub fn forget_album_ref_home_roots(
    dconn: &rusqlite::Connection,
    path: &str,
) -> Result<(), FilesError> {
    dconn
        .execute(
            "DELETE FROM photo_album_ref_homes WHERE path = ?1",
            rusqlite::params![path],
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Drop one recorded home of a source path from the source drive's notes.
pub fn forget_album_ref_home_root(
    dconn: &rusqlite::Connection,
    path: &str,
    home_drive: &str,
) -> Result<(), FilesError> {
    let exists = dconn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'photo_album_ref_homes'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(());
    }
    dconn
        .execute(
            "DELETE FROM photo_album_ref_homes WHERE path = ?1 AND home_drive = ?2",
            rusqlite::params![path, home_drive],
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Forget a home recorded in the host index for a source path. The table is
/// lazily created, so an absent row or table is a no-op.
pub fn forget_album_ref_home(
    conn: &rusqlite::Connection,
    drive_id: &str,
    path: &str,
    home_drive: &str,
) -> Result<(), FilesError> {
    conn.execute_batch(PHOTO_ALBUM_REF_HOMES_SCHEMA)
        .map_err(|e| FilesError::Db(e.into()))?;
    conn.execute(
        "DELETE FROM photo_album_ref_homes
         WHERE drive_id = ?1 AND path = ?2 AND home_drive = ?3",
        rusqlite::params![drive_id, path, home_drive],
    )
    .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Retire a recorded album home once no membership references `path` there.
/// A stale row would later be read as a live home and, once that drive is
/// unplugged, block a delete whose photo never used it.
pub fn retire_album_ref_home_if_unused(
    conn: &rusqlite::Connection,
    home_drive: &str,
    drive_id: &str,
    path: &str,
) -> Result<bool, FilesError> {
    let mounts: std::collections::HashMap<String, PathBuf> = crate::db::list_drives(conn)
        .map_err(FilesError::Db)?
        .into_iter()
        .filter(|d| d.state == "as_is" && !d.mount_point.is_empty())
        .map(|d| (d.id, PathBuf::from(d.mount_point)))
        .collect();
    let Some(home_root) = mounts.get(home_drive) else {
        // Cannot prove the last reference is gone while the home is away.
        return Ok(false);
    };
    let home_conn = match crate::drives::drive_db::open(home_root) {
        Ok(c) => c,
        Err(_) => return Ok(false),
    };
    let remaining: i64 = home_conn
        .query_row(
            "SELECT COUNT(*) FROM album_items WHERE drive_id = ?1 AND path = ?2",
            rusqlite::params![drive_id, path],
            |row| row.get(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    if remaining > 0 {
        return Ok(false);
    }
    forget_album_ref_home(conn, drive_id, path, home_drive)?;
    if let Ok((_, dconn)) = photo_identity_conn(conn, drive_id) {
        forget_album_ref_home_root(&dconn, path, home_drive)?;
    }
    Ok(true)
}

/// A rename whose membership update could not reach one album home. The home's
/// recorded path stays at `from_path`; this row is replayed when the home is
/// mounted again, instead of leaving its membership behind forever. A second
/// rename of the same file carries the row forward instead of writing a new
/// one, so the membership ends at the last destination rather than a vacant
/// intermediate one. `source_generation` is the generation of the membership
/// still sitting at `from_path`: the replay must not take a replacement's row.
const PENDING_ALBUM_REF_RENAMES_SCHEMA: &str =
    "CREATE TABLE IF NOT EXISTS pending_album_ref_renames (
     drive_id TEXT NOT NULL,
     from_path TEXT NOT NULL,
     to_path TEXT NOT NULL,
     home_drive TEXT NOT NULL,
     generation TEXT NOT NULL,
     source_generation TEXT NOT NULL DEFAULT '',
     PRIMARY KEY (drive_id, from_path, home_drive)
  )";

fn ensure_pending_album_ref_source(dconn: &rusqlite::Connection) -> Result<(), FilesError> {
    dconn
        .execute_batch(PENDING_ALBUM_REF_RENAMES_SCHEMA)
        .map_err(|e| FilesError::Db(e.into()))?;
    let has: i64 = dconn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('pending_album_ref_renames') WHERE name = 'source_generation'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    if has == 0 {
        dconn
            .execute_batch(
                "ALTER TABLE pending_album_ref_renames ADD COLUMN source_generation TEXT NOT NULL DEFAULT ''",
            )
            .map_err(|e| FilesError::Db(e.into()))?;
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct PendingAlbumRefRename {
    pub drive_id: String,
    pub from_path: String,
    pub to_path: String,
    pub home_drive: String,
    pub generation: String,
    pub source_generation: String,
}

pub fn note_pending_album_ref_rename(
    dconn: &rusqlite::Connection,
    drive_id: &str,
    from_path: &str,
    to_path: &str,
    home_drive: &str,
    generation: &str,
    source_generation: &str,
) -> Result<(), FilesError> {
    ensure_pending_album_ref_source(dconn)?;
    dconn
        .execute(
            "INSERT OR REPLACE INTO pending_album_ref_renames
                 (drive_id, from_path, to_path, home_drive, generation, source_generation)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![
                drive_id,
                from_path,
                to_path,
                home_drive,
                generation,
                source_generation
            ],
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Carry the deferred memberships of a file renamed again while their home was
/// still away. The membership itself is still at the original `from_path`;
/// only the destination and the generation to stamp move forward. Matching
/// the generation recorded at `previous_to` keeps a replacement renamed onto
/// that path from inheriting another file's deferred membership.
pub fn carry_pending_album_ref_renames_forward(
    dconn: &rusqlite::Connection,
    drive_id: &str,
    previous_to: &str,
    to_path: &str,
    generation: &str,
    previous_generation: &str,
) -> Result<(), FilesError> {
    ensure_pending_album_ref_source(dconn)?;
    dconn
        .execute(
            "UPDATE pending_album_ref_renames SET to_path = ?1, generation = ?2
             WHERE drive_id = ?3 AND to_path = ?4 AND generation = ?5",
            rusqlite::params![
                to_path,
                generation,
                drive_id,
                previous_to,
                previous_generation
            ],
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

pub fn pending_album_ref_renames(
    dconn: &rusqlite::Connection,
) -> Result<Vec<PendingAlbumRefRename>, FilesError> {
    let exists = dconn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'pending_album_ref_renames'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(Vec::new());
    }
    ensure_pending_album_ref_source(dconn)?;
    let mut stmt = dconn
        .prepare(
            "SELECT drive_id, from_path, to_path, home_drive, generation, source_generation
             FROM pending_album_ref_renames",
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    let rows = stmt
        .query_map([], |row| {
            Ok(PendingAlbumRefRename {
                drive_id: row.get(0)?,
                from_path: row.get(1)?,
                to_path: row.get(2)?,
                home_drive: row.get(3)?,
                generation: row.get(4)?,
                source_generation: row.get(5)?,
            })
        })
        .map_err(|e| FilesError::Db(e.into()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(rows)
}

fn clear_pending_album_ref_rename(
    dconn: &rusqlite::Connection,
    drive_id: &str,
    from_path: &str,
    home_drive: &str,
) -> Result<(), FilesError> {
    let exists = dconn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'pending_album_ref_renames'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(());
    }
    dconn
        .execute(
            "DELETE FROM pending_album_ref_renames
             WHERE drive_id = ?1 AND from_path = ?2 AND home_drive = ?3",
            rusqlite::params![drive_id, from_path, home_drive],
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

/// Replay the renames that an unavailable album home left pending. Only a home
/// that is mounted and readable now is attempted; the others keep their row.
pub fn reconcile_pending_album_ref_renames(
    conn: &rusqlite::Connection,
    drive_id: &str,
) -> Result<PhotoWorkSweep, FilesError> {
    let (root, dconn) = photo_identity_conn(conn, drive_id)?;
    let pending = pending_album_ref_renames(&dconn)?;
    let homes: std::collections::HashMap<String, PathBuf> = crate::db::list_drives(conn)
        .map_err(FilesError::Db)?
        .into_iter()
        .filter(|d| d.state == "as_is" && !d.mount_point.is_empty())
        .map(|d| (d.id, PathBuf::from(d.mount_point)))
        .collect();
    let mut result = PhotoWorkSweep::default();
    for item in pending {
        if item.drive_id != drive_id {
            continue;
        }
        let Some(home_root) = homes.get(&item.home_drive) else {
            continue;
        };
        // Revalidate the destination before replaying. The home may have come
        // back after another file took `to_path`; stamping that replacement
        // with a membership from this rename would attach the wrong file's
        // row and cover.
        let dest_still_ours = if item.generation.is_empty() {
            true
        } else {
            let canonical = canonical_rel(&item.to_path)?;
            let real = real_rel(&root, &canonical);
            let disk = crate::private::disk_rel(&root, real.as_ref());
            std::fs::symlink_metadata(root.join(disk))
                .ok()
                .is_some_and(|meta| {
                    entry_generation(&meta) == metadata_generation(&item.generation)
                })
        };
        if !dest_still_ours {
            continue;
        }
        if crate::photos::rename_album_item_refs_on_home(
            home_root,
            &item.drive_id,
            &item.from_path,
            &item.to_path,
            &item.generation,
            &item.source_generation,
        )
        .is_err()
        {
            // The row stays pending. Report it so the outer sweep keeps
            // retrying instead of treating this pass as finished.
            result.retry_needed = true;
            continue;
        }
        rename_album_ref_home_root(
            &dconn,
            &item.from_path,
            &item.to_path,
            &item.generation,
            &item.home_drive,
        )?;
        // Delete snapshots consult the host index, so it must follow the same
        // rename as the source drive's note.
        rename_album_ref_home(
            conn,
            &item.drive_id,
            &item.from_path,
            &item.to_path,
            &item.home_drive,
        )?;
        clear_pending_album_ref_rename(&dconn, &item.drive_id, &item.from_path, &item.home_drive)?;
        result.settled += 1;
    }
    Ok(result)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct PhotoCleanupOwner {
    generation: String,
    favorites: Vec<OwnedFavorite>,
    album_items: Vec<OwnedAlbumRef>,
}

/// A generation name that can be compared without hashing under the database
/// lock. A replacement changes the inode or its change times even when it
/// keeps the name, size and whole-second mtime.
fn entry_generation(meta: &std::fs::Metadata) -> String {
    let (dev, ino) = entry_identity(meta);
    let (mtime, ctime) = change_times(meta);
    format!(
        "{}:{}:{}:{}:{}:{}:{}",
        dev,
        ino,
        meta.len(),
        mtime.0,
        mtime.1,
        ctime.0,
        ctime.1
    )
}

/// Strip the content hash from a stored generation so it can be compared with
/// a generation read from metadata alone. `photo_generation` carries eight
/// fields (hash included); `entry_generation` carries the same seven metadata
/// fields without hashing under the database lock. Comparing the two raw
/// strings never matches and would let a failed move strip a live photo.
fn metadata_generation(generation: &str) -> String {
    let mut parts: Vec<&str> = generation.split(':').collect();
    if parts.len() == 8 {
        // dev:ino:size:hash:mtime_sec:mtime_nsec:ctime_sec:ctime_nsec
        parts.remove(3);
    }
    parts.join(":")
}

/// The part of a generation that survives a rename: device, inode, size and
/// mtime. ctime changes when the entry is renamed, so comparing it would make
/// every landed Trash entry look like a different file.
fn moved_entry_identity(generation: &str) -> String {
    metadata_generation(generation)
        .split(':')
        .take(5)
        .collect::<Vec<_>>()
        .join(":")
}

/// Record which file generation owned this path's favorites and album refs
/// before a receipted move. Called under the drive lock, before the rename, so
/// a later replay can tell those rows from ones a replacement earned.
pub fn record_photo_cleanup_owner(
    conn: &rusqlite::Connection,
    drive_id: &str,
    op_id: &str,
    rel: &str,
    content: Option<&SourceContent>,
) -> Result<(), FilesError> {
    if op_id.is_empty() {
        return Ok(());
    }
    let (root, dconn) = photo_identity_conn(conn, drive_id)?;
    let canonical = canonical_rel(rel)?;
    let real = real_rel(&root, &canonical);
    let disk = crate::private::disk_rel(&root, real.as_ref());
    let path = root.join(disk);
    let generation = match std::fs::symlink_metadata(&path) {
        Ok(meta) if content.is_none() => entry_generation(&meta),
        Ok(_) if content.is_some_and(|proof| source_content_still_matches(&path, proof)) => {
            photo_generation(content.unwrap())
        }
        // The proof no longer names this entry; the snapshot taken beside this
        // call will refuse the move, so no owner row is needed.
        _ => return Ok(()),
    };
    dconn
        .execute_batch(PHOTO_CLEANUP_OWNERS_SCHEMA)
        .map_err(|e| FilesError::Db(e.into()))?;
    ensure_membership_ids(&dconn)?;
    // Favorites for a photo live in that photo's drive database only.
    let mut stmt = dconn
        .prepare("SELECT user_id, created_at, membership_id FROM favorites WHERE path = ?1")
        .map_err(|e| FilesError::Db(e.into()))?;
    let favorites = stmt
        .query_map(rusqlite::params![real.as_ref()], |row| {
            Ok(OwnedFavorite {
                user_id: row.get(0)?,
                created_at: row.get(1)?,
                membership_id: row.get(2)?,
            })
        })
        .map_err(|e| FilesError::Db(e.into()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| FilesError::Db(e.into()))?;
    drop(stmt);
    // Album items live in the album's home database, which can be a different
    // drive. Read each home that is here now, and remember it on the source
    // drive so a later rename can repair memberships and covers there too. A
    // home we cannot read is recorded only when a ref was actually noted for
    // this path: an unrelated unplugged drive must never block the receipt.
    let homes: Vec<(String, PathBuf)> = crate::db::list_drives(conn)
        .map_err(FilesError::Db)?
        .into_iter()
        .map(|d| (d.id, PathBuf::from(d.mount_point)))
        .collect();
    let tracked_homes = album_ref_homes(conn, drive_id, real.as_ref())?;
    let mut album_items = Vec::new();
    for (home_id, home_root) in homes {
        let home_conn = if home_root.as_os_str().is_empty() {
            None
        } else {
            crate::drives::drive_db::open(&home_root).ok()
        };
        let Some(home_conn) = home_conn else {
            if tracked_homes.contains(&home_id) {
                album_items.push(OwnedAlbumRef {
                    album_id: String::new(),
                    drive_id: drive_id.to_string(),
                    added_at: 0,
                    membership_id: String::new(),
                    home_drive: home_id,
                    generation: generation.clone(),
                    path: String::new(),
                });
            }
            continue;
        };
        ensure_membership_ids(&home_conn)?;
        let mut stmt = home_conn
            .prepare("SELECT album_id, drive_id, added_at, membership_id, COALESCE(generation, '') FROM album_items WHERE drive_id = ?1 AND path = ?2")
            .map_err(|e| FilesError::Db(e.into()))?;
        let rows = stmt
            .query_map(rusqlite::params![drive_id, real.as_ref()], |row| {
                Ok(OwnedAlbumRef {
                    album_id: row.get(0)?,
                    drive_id: row.get(1)?,
                    added_at: row.get(2)?,
                    membership_id: row.get(3)?,
                    home_drive: home_id.clone(),
                    generation: row.get(4)?,
                    path: String::new(),
                })
            })
            .map_err(|e| FilesError::Db(e.into()))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| FilesError::Db(e.into()))?;
        drop(stmt);
        for row in &rows {
            note_album_ref_home(conn, drive_id, real.as_ref(), &row.home_drive)?;
            note_album_ref_home_root(
                &dconn,
                real.as_ref(),
                &row.home_drive,
                home_root.to_string_lossy().as_ref(),
                &row.album_id,
                &row.generation,
            )?;
        }
        album_items.extend(rows);
    }
    // A deferred rename leaves the album membership at its original path while
    // the photo already lives at `real`. The delete snapshot looks up homes by
    // `real`, so without this row the cleanup would miss a membership that the
    // home note still keeps at the old path. Match the pending rename to this
    // exact generation so a replacement's row is never taken over.
    let moved_identity = std::fs::symlink_metadata(&path)
        .map(|meta| moved_entry_identity(&entry_generation(&meta)))
        .unwrap_or_default();
    if !moved_identity.is_empty() {
        for pending in pending_album_ref_renames(&dconn).unwrap_or_default() {
            if pending.drive_id != drive_id
                || pending.to_path != real.as_ref()
                || pending.from_path == real.as_ref()
                || pending.generation.is_empty()
                || moved_entry_identity(&metadata_generation(&pending.generation)) != moved_identity
            {
                continue;
            }
            note_album_ref_home(conn, drive_id, &pending.from_path, &pending.home_drive)?;
            album_items.push(OwnedAlbumRef {
                album_id: String::new(),
                drive_id: drive_id.to_string(),
                added_at: 0,
                membership_id: String::new(),
                home_drive: pending.home_drive,
                generation: if pending.source_generation.is_empty() {
                    pending.generation
                } else {
                    pending.source_generation
                },
                path: pending.from_path,
            });
        }
    }
    let owner = PhotoCleanupOwner {
        generation,
        favorites,
        album_items,
    };
    dconn
        .execute(
            "INSERT OR REPLACE INTO photo_cleanup_owners (op_id, generation, favorites, album_items)
             VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![
                op_id,
                owner.generation,
                payload_favorites(&owner),
                payload_albums(&owner)
            ],
        )
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

fn payload_favorites(owner: &PhotoCleanupOwner) -> String {
    serde_json::to_string(&owner.favorites).unwrap_or_else(|_| "[]".to_string())
}

fn payload_albums(owner: &PhotoCleanupOwner) -> String {
    serde_json::to_string(&owner.album_items).unwrap_or_else(|_| "[]".to_string())
}

fn photo_cleanup_owner(
    conn: &rusqlite::Connection,
    drive_id: &str,
    op_id: &str,
) -> Result<Option<PhotoCleanupOwner>, FilesError> {
    use rusqlite::OptionalExtension;
    let (_, dconn) = photo_identity_conn(conn, drive_id)?;
    let exists = dconn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'photo_cleanup_owners'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(None);
    }
    let row: Option<(String, String, String)> = dconn
        .query_row(
            "SELECT favorites, album_items, generation FROM photo_cleanup_owners WHERE op_id = ?1",
            rusqlite::params![op_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|e| FilesError::Db(e.into()))?;
    Ok(
        row.map(|(favorites, album_items, generation)| PhotoCleanupOwner {
            generation,
            favorites: serde_json::from_str(&favorites).unwrap_or_default(),
            album_items: serde_json::from_str(&album_items).unwrap_or_default(),
        }),
    )
}

/// Replay the recorded photo cleanup for a receipt that outlived its window.
/// The owner payload lives on the source drive and has no TTL; only the
/// client's operation id does. A still-away home leaves the row pending.
pub fn reconcile_pending_photo_cleanup(
    conn: &rusqlite::Connection,
    drive_id: &str,
    op_id: &str,
) -> Result<bool, FilesError> {
    let Some(pending) = pending_photo_cleanup(conn, op_id)? else {
        return Ok(false);
    };
    if pending.drive_id != drive_id {
        return Ok(false);
    }
    let (root, _) = photo_identity_conn(conn, drive_id)?;
    // The intent is written before the rename, so a crash can leave it behind
    // with no move to repair. Without a recorded landing, require the entry the
    // receipt named to exist. A row that remembers the landed move keeps its
    // cleanup owed even after Trash was emptied: the generation guard inside
    // the reconcile still decides whether the source path was vacated by this
    // same file.
    if !pending.trash_path.is_empty() && !pending.move_landed {
        let Some(entry) = pending
            .trash_path
            .strip_prefix(&format!("{TRASH_API_ALIAS}/"))
        else {
            return Ok(false);
        };
        if entry.is_empty() || entry.contains('/') {
            return Ok(false);
        }
        // An ordinary Trash entry has no private row, so the old private-only
        // check skipped its cleanup for ever. Verify the entry's identity
        // against the owner recorded before the move: a replacement at that
        // name carries a different generation.
        if !cleanup_entry_landed(conn, drive_id, op_id, &root, entry)? {
            return Ok(false);
        }
    }
    let canonical = canonical_rel(&pending.path)?;
    let real = real_rel(&root, &canonical);
    let disk = crate::private::disk_rel(&root, real.as_ref());
    let original_free = std::fs::symlink_metadata(root.join(disk)).is_err();
    reconcile_photo_cleanup_after_move(conn, drive_id, &pending.path, false, op_id, original_free)?;
    clear_pending_photo_cleanup(conn, op_id)?;
    Ok(true)
}

/// Outcome of a deferred-photo-work sweep. `retry_needed` says a row stayed
/// pending because its home was unavailable or failed; the caller must sweep
/// again rather than treating one 200 response as the end of the work.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PhotoWorkSweep {
    pub settled: usize,
    pub retry_needed: bool,
}

/// Replay every pending cleanup whose work can be done now. The client may
/// have dropped the operation id after its receipt expired, so waiting for
/// another probe would strand a home that comes back later. A still-away home
/// leaves its row for the next sweep.
pub fn reconcile_pending_photo_cleanups(
    conn: &rusqlite::Connection,
) -> Result<PhotoWorkSweep, FilesError> {
    let exists = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'pending_photo_cleanups'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| FilesError::Db(e.into()))?
        > 0;
    if !exists {
        return Ok(PhotoWorkSweep::default());
    }
    let mut stmt = conn
        .prepare("SELECT op_id, drive_id, user_id FROM pending_photo_cleanups")
        .map_err(|e| FilesError::Db(e.into()))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| FilesError::Db(e.into()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| FilesError::Db(e.into()))?;
    drop(stmt);
    let mut result = PhotoWorkSweep::default();
    for (op_id, drive_id, _user_id) in rows {
        match reconcile_pending_photo_cleanup(conn, &drive_id, &op_id) {
            Ok(true) => result.settled += 1,
            // The row is still pending, so this pass did not finish the work.
            Ok(false) | Err(_) => result.retry_needed = true,
        }
    }
    // Sweep staged forms from their own table. A cleanup row can settle while
    // its receipt is still live, and that is exactly when staging recovery
    // declines to act. Waiting for another cleanup row to discover the move
    // would lose the only durable note once the cleanup row is gone.
    for (op_id, user_id) in trash_form_staging_ops(conn)? {
        match reconcile_expired_form_staging(conn, &op_id, &user_id) {
            Ok(true) => result.settled += 1,
            // A live receipt still owns the move. The daemon clock resolves it
            // at expiry (see `arm_form_staging_recovery`), so this pass does
            // not have to keep a client polling for a day. Neither a live
            // receipt nor a foreign owner means a home is unavailable.
            Ok(false) => {}
            Err(_) => result.retry_needed = true,
        }
    }
    Ok(result)
}

/// Sweep all deferred photo work: cleanups left by a home that was away, and
/// membership renames left by a home that was unplugged. Called when drives
/// become available again, so neither depends on a client still holding an id.
/// A failed per-item replay is reported as `retry_needed` instead of being
/// hidden behind a successful response: the caller keeps sweeping while a row
/// is still pending and a home may yet come back.
pub fn reconcile_pending_photo_work(
    conn: &rusqlite::Connection,
) -> Result<PhotoWorkSweep, FilesError> {
    let mut result = reconcile_pending_photo_cleanups(conn)?;
    let drives: Vec<String> = crate::db::list_drives(conn)
        .map_err(FilesError::Db)?
        .into_iter()
        .filter(|d| d.state == "as_is" && !d.mount_point.is_empty())
        .map(|d| d.id)
        .collect();
    for drive_id in drives {
        match reconcile_pending_album_ref_renames(conn, &drive_id) {
            Ok(sweep) => {
                result.settled += sweep.settled;
                result.retry_needed |= sweep.retry_needed;
            }
            Err(_) => result.retry_needed = true,
        }
    }
    Ok(result)
}

/// A replay must not settle while a home named by the receipt is unreachable.
/// The ordinary cleanup only purges the drives mounted right now, so an
/// unplugged home would keep the deleted generation's membership while the
/// receipt claimed the move had been fully repaired.
fn ensure_recorded_album_homes_available(
    conn: &rusqlite::Connection,
    drive_id: &str,
    owner: &PhotoCleanupOwner,
) -> Result<(), FilesError> {
    let mounted: std::collections::HashSet<String> = crate::db::list_drives(conn)
        .map_err(FilesError::Db)?
        .into_iter()
        .filter(|d| d.state == "as_is" && !d.mount_point.is_empty())
        .map(|d| d.id)
        .collect();
    for item in &owner.album_items {
        let home_id = if item.home_drive.is_empty() {
            drive_id
        } else {
            item.home_drive.as_str()
        };
        if home_id != drive_id && !mounted.contains(home_id) {
            return Err(FilesError::Io(std::io::Error::other(format!(
                "an album is on drive {home_id}, which is not available"
            ))));
        }
    }
    Ok(())
}

/// An initial receipted delete must not complete while a home the receipt
/// recorded is away. Its ordinary cleanup only sees mounted drives, so the
/// leftover membership would become invisible once the home returns.
pub fn ensure_recorded_cleanup_homes_available(
    conn: &rusqlite::Connection,
    drive_id: &str,
    op_id: &str,
) -> Result<(), FilesError> {
    let Some(owner) = photo_cleanup_owner(conn, drive_id, op_id)? else {
        return Ok(());
    };
    ensure_recorded_album_homes_available(conn, drive_id, &owner)
}

/// Reconcile photo records before a receipt completes. With an empty original
/// path this is the ordinary checked cleanup. When a replacement took the path,
/// purge only the exact favorites and album refs the receipt recorded as
/// belonging to the deleted generation: skipping them would let old memberships
/// follow the replacement, while purging by path alone would take the
/// replacement's own rows with them.
fn reconcile_photo_cleanup_after_move(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    was_dir: bool,
    op_id: &str,
    original_free: bool,
) -> Result<(), FilesError> {
    let Some(owner) = photo_cleanup_owner(conn, drive_id, op_id)? else {
        return if original_free {
            cleanup_photo_after_move(conn, drive_id, rel, was_dir)
        } else {
            Ok(())
        };
    };
    // Both replay paths below must wait for every home the receipt recorded.
    // On a vacant path the ordinary cleanup scans only the mounted drives; a
    // home that is offline now still owns memberships from this generation.
    ensure_recorded_album_homes_available(conn, drive_id, &owner)?;
    if original_free {
        cleanup_photo_after_move(conn, drive_id, rel, was_dir)?;
        retire_deferred_album_memberships(conn, drive_id, &owner)?;
        retire_deferred_album_renames(conn, drive_id, &owner)?;
        return Ok(());
    }
    let (root, _) = photo_identity_conn(conn, drive_id)?;
    let canonical = canonical_rel(rel)?;
    let real = real_rel(&root, &canonical);
    let disk = crate::private::disk_rel(&root, real.as_ref());
    let current = std::fs::symlink_metadata(root.join(disk))
        .ok()
        .as_ref()
        .map(entry_generation);
    let recorded_metadata = metadata_generation(&owner.generation);
    if current.as_deref() == Some(recorded_metadata.as_str()) {
        // The deleted generation is still at the original path: this move
        // never landed (the rename failed, or the daemon stopped before it).
        // Stripping favorites and album memberships here would take them from
        // a live photo. Only a landed move may run this cleanup.
        return Ok(());
    }
    // A same path on another drive can have the same user and second. Only the
    // source drive's database holds the favorite this receipt recorded.
    let source = crate::drives::drive_db::open(&root).map_err(files_error_from_drive_db)?;
    ensure_membership_ids(&source)?;
    for fav in &owner.favorites {
        source
            .execute(
                "DELETE FROM favorites WHERE user_id = ?1 AND path = ?2 AND created_at = ?3 AND membership_id = ?4",
                rusqlite::params![
                    fav.user_id,
                    real.as_ref(),
                    fav.created_at,
                    fav.membership_id
                ],
            )
            .map_err(|e| FilesError::Db(e.into()))?;
    }
    let homes: std::collections::HashMap<String, PathBuf> = crate::db::list_drives(conn)
        .map_err(FilesError::Db)?
        .into_iter()
        .filter(|d| d.state == "as_is" && !d.mount_point.is_empty())
        .map(|d| (d.id, PathBuf::from(d.mount_point)))
        .collect();
    // Every home recorded on the source drive must be reconciled before this
    // receipt completes. A home that is unplugged now still owns memberships
    // from this generation; skipping them would leave them attached to a
    // replacement and mark the move as fully repaired.
    for item in &owner.album_items {
        let home_id = if item.home_drive.is_empty() {
            drive_id
        } else {
            item.home_drive.as_str()
        };
        let Some(home_root) = homes.get(home_id) else {
            return Err(FilesError::Io(std::io::Error::other(format!(
                "an album is on drive {home_id}, which is not available"
            ))));
        };
        // A deferred rename keeps its membership at the original path while the
        // deleted photo lives at `real`. Retire that row too, or it stays behind
        // when the destination is vacated by the move and replay skips the
        // rename.
        let member_path = if item.path.is_empty() {
            real.as_ref()
        } else {
            item.path.as_str()
        };
        if item.membership_id.is_empty() {
            // The home was away when the receipt was captured, so there was no
            // row to key by id. Purge only memberships stamped with this
            // generation: a replacement added after the home returned carries
            // its own generation and must keep its row and its cover.
            let generation = if item.generation.is_empty() {
                owner.generation.as_str()
            } else {
                item.generation.as_str()
            };
            crate::photos::remove_album_items_for_path_of_generation(
                home_root,
                &item.drive_id,
                member_path,
                generation,
            )
            .map_err(|e| FilesError::Io(std::io::Error::other(e.to_string())))?;
            retire_album_ref_home_if_unused(conn, home_id, &item.drive_id, member_path)?;
            continue;
        }
        let home_conn =
            crate::drives::drive_db::open(home_root).map_err(files_error_from_drive_db)?;
        ensure_membership_ids(&home_conn)?;
        // Removing a recorded membership can be the album's cover; the shared
        // helper repairs the cover in the same database transaction.
        crate::photos::remove_album_item_membership(
            &home_conn,
            &item.album_id,
            &item.drive_id,
            member_path,
            &item.membership_id,
            item.added_at,
        )
        .map_err(FilesError::Db)?;
        retire_album_ref_home_if_unused(conn, home_id, &item.drive_id, member_path)?;
    }
    retire_deferred_album_renames(conn, drive_id, &owner)?;
    // Previews and the index row belong to the replacement now. Leave them.
    Ok(())
}

/// Snapshot-aware cleanup for the first receipted delete, matching what a
/// replay does. The move just vacated the original path, but a deferred rename
/// can still leave an album membership at an earlier path; purging only the
/// current path would let that row survive when the home comes back before the
/// receipt completes. The owner check inside the reconcile also refuses to
/// settle while a home named by the receipt is unavailable.
pub fn reconcile_photo_cleanup_after_delete(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    was_dir: bool,
    op_id: &str,
) -> Result<(), FilesError> {
    let (root, _) = photo_identity_conn(conn, drive_id)?;
    let canonical = canonical_rel(rel)?;
    let real = real_rel(&root, &canonical);
    let disk = crate::private::disk_rel(&root, real.as_ref());
    let original_free = std::fs::symlink_metadata(root.join(disk)).is_err();
    reconcile_photo_cleanup_after_move(conn, drive_id, rel, was_dir, op_id, original_free)
}

/// Purge the membership a deferred rename left at the original path. The
/// ordinary cleanup only visits the deleted photo's current path, so this
/// handles the rows whose replay can no longer land there.
fn retire_deferred_album_memberships(
    conn: &rusqlite::Connection,
    drive_id: &str,
    owner: &PhotoCleanupOwner,
) -> Result<(), FilesError> {
    let homes: std::collections::HashMap<String, PathBuf> = crate::db::list_drives(conn)
        .map_err(FilesError::Db)?
        .into_iter()
        .filter(|d| d.state == "as_is" && !d.mount_point.is_empty())
        .map(|d| (d.id, PathBuf::from(d.mount_point)))
        .collect();
    for item in &owner.album_items {
        if item.path.is_empty() {
            continue;
        }
        let home_id = if item.home_drive.is_empty() {
            drive_id
        } else {
            item.home_drive.as_str()
        };
        let Some(home_root) = homes.get(home_id) else {
            return Err(FilesError::Io(std::io::Error::other(format!(
                "an album is on drive {home_id}, which is not available"
            ))));
        };
        let generation = if item.generation.is_empty() {
            owner.generation.as_str()
        } else {
            item.generation.as_str()
        };
        crate::photos::remove_album_items_for_path_of_generation(
            home_root,
            &item.drive_id,
            &item.path,
            generation,
        )
        .map_err(|e| FilesError::Io(std::io::Error::other(e.to_string())))?;
    }
    Ok(())
}

/// Once the membership a deferred rename left behind has been retired, drop the
/// note. Replaying it later would only stamp a membership onto the now-vacant
/// destination path.
fn retire_deferred_album_renames(
    conn: &rusqlite::Connection,
    drive_id: &str,
    owner: &PhotoCleanupOwner,
) -> Result<(), FilesError> {
    let (_, dconn) = photo_identity_conn(conn, drive_id)?;
    for item in &owner.album_items {
        if item.path.is_empty() {
            continue;
        }
        let home_id = if item.home_drive.is_empty() {
            drive_id
        } else {
            item.home_drive.as_str()
        };
        clear_pending_album_ref_rename(&dconn, &item.drive_id, &item.path, &item.home_drive)?;
        retire_album_ref_home_if_unused(conn, home_id, &item.drive_id, &item.path)?;
    }
    Ok(())
}

/// Replay-only repair for a move whose rename landed but whose bookkeeping did
/// not. `finish_trash_move` keys its repair on the original path; after an
/// interrupted move a replacement may live there with its own private row,
/// grants and previews. This variant only touches the records the receipt
/// captured before the rename, and only when the landed entry still has that
/// item's filesystem identity.
pub fn repair_trash_move(
    conn: &rusqlite::Connection,
    drive_id: &str,
    original_rel: &str,
    trash_path: &str,
    op_id: &str,
    snapshot: &db::DeleteSnapshot,
) -> Result<(), FilesError> {
    repair_trash_move_with_content(
        conn,
        drive_id,
        original_rel,
        trash_path,
        op_id,
        snapshot,
        None,
    )
}

/// [`repair_trash_move`] with the landed entry's fingerprint already read.
/// Reusing one proof for both the match check and the repair keeps an
/// incomplete replay from hashing the same file twice under the database lock.
pub fn repair_trash_move_with_content(
    conn: &rusqlite::Connection,
    drive_id: &str,
    original_rel: &str,
    trash_path: &str,
    op_id: &str,
    snapshot: &db::DeleteSnapshot,
    content: Option<&SourceContent>,
) -> Result<(), FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let layout = crate::drives::layout::Layout::detect(&root).ok_or_else(|| {
        FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "drive is not adopted",
        ))
    })?;
    let entry = trash_path
        .strip_prefix(&format!("{TRASH_API_ALIAS}/"))
        .filter(|entry| !entry.is_empty() && !entry.contains('/'))
        .ok_or_else(|| {
            FilesError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "invalid trash entry",
            ))
        })?;
    let trash_rel = real_rel(&root, &canonical_rel(original_rel)?)
        .into_owned()
        .trim()
        .trim_matches('/')
        .to_string();
    let new_rel = format!("{}/{}", layout.trash_name(), entry);
    let Some(dest) = trash_entry_disk_path(conn, drive_id, original_rel, trash_path)? else {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "the recorded trash entry is gone",
        )));
    };
    let meta = std::fs::symlink_metadata(&dest).map_err(FilesError::Io)?;
    let expected = snapshot.source_identity().ok_or_else(|| {
        FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "the receipt has no source identity",
        ))
    })?;
    if entry_identity(&meta) != expected
        || snapshot
            .source_content()
            .is_some_and(|(hash, size)| match content {
                Some(proof) => {
                    !source_content_still_matches(&dest, proof)
                        || proof.hash != hash
                        || proof.size != size
                }
                None => !source_fingerprint(&dest)
                    .map(|(actual_hash, actual_size)| {
                        actual_hash.as_deref() == Some(hash) && actual_size == Some(size)
                    })
                    .unwrap_or(false),
            })
    {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "the trash entry belongs to another file",
        )));
    }
    let was_dir = meta.is_dir();

    // Use the disk path recorded before any rename, not the logical path's
    // current translation. An earlier attempt may already have repathed the
    // private row, so resolving `trash_rel` now can point at the replacement
    // (or nowhere) and leave a private form's answers sidecar orphaned.
    let current_disk = crate::private::disk_rel(&root, &trash_rel);
    let from = if snapshot.source_disk_path.is_empty() {
        root.join(&current_disk)
    } else {
        root.join(&snapshot.source_disk_path)
    };

    // Only the exact private row the receipt saw may be repathed. A different
    // row now at the original path belongs to a replacement and stays put.
    if !snapshot.private_id.is_empty()
        && crate::private::item_at(&root, &trash_rel)
            .is_some_and(|item| item.id == snapshot.private_id)
    {
        crate::private::repath(&root, &trash_rel, &new_rel).map_err(FilesError::Db)?;
    }

    // Recents and previews are keyed by the logical path, so leave a
    // replacement's own entries alone when one now occupies that path.
    let original_free = std::fs::symlink_metadata(root.join(&current_disk))
        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
    if original_free {
        let _ = crate::files::recents::drop_under(conn, drive_id, &trash_rel);
    }
    // The answers sidecar is keyed by the persisted opaque disk path, not by
    // the logical path. A replacement private form gets a new opaque name of
    // its own, so it cannot own the recorded path: move the original answers
    // even when a replacement makes `original_free` false. Only a legacy
    // receipt without a recorded path needs the logical-path check.
    let sidecar_is_original = if snapshot.source_disk_path.is_empty() {
        original_free
    } else if original_free {
        // The original path is vacant, so nothing can own the recorded disk
        // path now. An ordinary form's translated path equals that path, and
        // its answers would otherwise be skipped just because no private
        // rename changed the spelling.
        true
    } else {
        // A replacement holds the path. Only a private replacement gets a new
        // opaque name, leaving the recorded sidecar ours to move.
        crate::private::disk_rel(&root, &trash_rel) != snapshot.source_disk_path
    };
    if sidecar_is_original {
        let name = trash_rel
            .rsplit('/')
            .next()
            .unwrap_or(&trash_rel)
            .to_string();
        // A collision can move a form's companions to a suffixed entry before
        // the document rename lands. The journal records where each companion
        // is, so a replay after a crash between the two moves finishes only
        // the one still behind instead of moving both from one endpoint.
        if !op_id.is_empty()
            && let Some(sidecars) = trash_form_staging_sidecar_paths(conn, op_id).ok().flatten()
        {
            // A note can point at an endpoint whose rename landed before the
            // journal update, leaving it empty. Verify each note against the
            // disk and fall back to the other endpoints instead of moving from
            // a source that no longer holds the companion.
            let candidates = vec![
                (from.clone(), String::new()),
                (dest.clone(), entry.to_string()),
            ];
            let mut uploads_from = locate_form_sidecar(
                &root,
                sidecars.uploads_from.as_ref(),
                &candidates,
                &from,
                false,
            )?;
            let mut answers_from = locate_form_sidecar(
                &root,
                sidecars.answers_from.as_ref(),
                &candidates,
                &from,
                true,
            )?;
            move_form_uploads(&root, &uploads_from, &dest)?;
            uploads_from = dest.clone();
            note_trash_form_staging_sidecar_paths(
                conn,
                op_id,
                Some(&uploads_from),
                Some(&answers_from),
            )?;
            // A split SQLite family can be spread across the journaled
            // endpoints, so reconcile each file instead of moving the whole
            // family from the one path the journal named. Keep every endpoint
            // earlier attempts recorded: a collision can advance the entry
            // past a path that still holds the rest of the SQLite family.
            let mut sources = trash_form_staging_answer_sources(conn, op_id)?;
            for (candidate, _) in &candidates {
                if !sources.contains(candidate) {
                    sources.push(candidate.clone());
                }
            }
            if !sources.contains(&answers_from) {
                sources.push(answers_from.clone());
            }
            note_trash_form_staging_answer_sources(conn, op_id, &sources)?;
            reconcile_form_answers(&root, &sources, &dest)?;
            answers_from = dest.clone();
            note_trash_form_staging_sidecar_paths(
                conn,
                op_id,
                Some(&uploads_from),
                Some(&answers_from),
            )?;
        } else {
            // Legacy rows name one source entry for the whole transfer.
            let leaf = crate::private::disk_leaf(&root, &trash_rel);
            let disk_at = |entry: &str| {
                layout
                    .trash_dir(&root)
                    .join(leaf.as_deref().unwrap_or(entry))
            };
            let has_sidecars = |file: &std::path::Path| {
                crate::api::forms::files_dir_for(&root, file).is_some_and(|p| p.exists())
                    || crate::api::forms::responses_db_for(&root, file).is_some_and(|p| p.exists())
            };
            let recorded = trash_form_staging_pair(conn, op_id).ok().flatten();
            let staged_source = recorded.as_ref().and_then(|(from_entry, to_entry)| {
                if has_sidecars(&disk_at(from_entry)) && from_entry != entry {
                    Some((disk_at(from_entry), from_entry.clone()))
                } else if has_sidecars(&disk_at(to_entry)) && to_entry != entry {
                    Some((disk_at(to_entry), to_entry.clone()))
                } else {
                    None
                }
            });
            let already_landed = recorded.as_ref().is_some_and(|(from_entry, to_entry)| {
                (from_entry == entry || to_entry == entry) && has_sidecars(&disk_at(entry))
            });
            if let Some((source, from_name)) = staged_source {
                crate::api::forms::repath_form_files_named_checked(
                    &root, &source, &from_name, &root, &dest, entry,
                )
                .map_err(FilesError::Io)?;
            } else if !already_landed {
                crate::api::forms::repath_form_files_named_checked(
                    &root, &from, &name, &root, &dest, entry,
                )
                .map_err(FilesError::Io)?;
            }
        }
    }
    // Provenance comes from the snapshot, not from whatever sits at the path
    // now: the private boundary that protected the deleted item may be gone.
    write_trash_meta(
        &root,
        entry,
        &TrashMeta {
            original_path: snapshot.original_path.clone(),
            private_owner: snapshot.private_owner.clone(),
            private_path: snapshot.private_path.clone(),
        },
    )?;
    // Trash is a revoke, not a move: drop only the grants this move revoked.
    drop_subject_ids(conn, &snapshot.grant_ids)?;
    note_write(conn, drive_id, &trash_rel);
    // A landed receipt replays without the normal delete's post-move cleanup.
    // Reconciliation must succeed before the receipt completes: otherwise a
    // later replay would answer success with a trashed picture still in its
    // index row and album. A reused path no longer skips this step.
    reconcile_photo_cleanup_after_move(conn, drive_id, &trash_rel, was_dir, op_id, original_free)?;
    Ok(())
}

/// What a top-level trash entry remembers: where it came from and the
/// private folder it sat under when it was deleted (`private_*` empty when
/// it was not protected). Provenance survives the boundary's row moving or
/// disappearing — a private folder renamed, trashed, or purged later can
/// never expose a child that was deleted while inside it.
#[derive(Debug, Clone, Default)]
pub struct TrashMeta {
    pub original_path: String,
    /// Owner of the private folder the item sat under ("" = none).
    pub private_owner: String,
    /// That private folder's path at delete time.
    pub private_path: String,
}

fn write_trash_meta(
    drive_root: &Path,
    entry_name: &str,
    meta: &TrashMeta,
) -> Result<(), FilesError> {
    let conn = crate::drives::drive_db::open(drive_root).map_err(files_error_from_drive_db)?;
    conn.execute(
        "INSERT OR REPLACE INTO trash_meta (entry_name, original_path, private_owner, private_path)
         VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![
            entry_name,
            meta.original_path,
            meta.private_owner,
            meta.private_path
        ],
    )
    .map_err(|e| FilesError::Db(e.into()))?;
    Ok(())
}

fn read_trash_meta(drive_root: &Path, entry_name: &str) -> Option<TrashMeta> {
    let conn = crate::drives::drive_db::open(drive_root).ok()?;
    conn.query_row(
        "SELECT original_path, private_owner, private_path FROM trash_meta WHERE entry_name = ?1",
        rusqlite::params![entry_name],
        |row| {
            Ok(TrashMeta {
                original_path: row.get(0)?,
                private_owner: row.get(1)?,
                private_path: row.get(2)?,
            })
        },
    )
    .ok()
}

fn remove_trash_meta(drive_root: &Path, entry_name: &str) {
    if let Ok(conn) = crate::drives::drive_db::open(drive_root) {
        let _ = conn.execute(
            "DELETE FROM trash_meta WHERE entry_name = ?1",
            rusqlite::params![entry_name],
        );
    }
}

/// The entry name inside the trash dir, from a real `{prefix}-trash/<entry>`
/// rel path.
fn trash_entry_name(trash_rel: &str) -> Option<&str> {
    if !is_trash_rel(trash_rel) {
        return None;
    }
    trash_rel
        .split_once('/')
        .map(|(_, name)| name)
        .filter(|name| !name.is_empty())
}

/// The leaf name a trash path should display as. `trash_rel` is the real
/// `{prefix}-trash/...` form. Top-level entries strip their `{nonce}-`
/// prefix; deeper paths already carry real names. `None` when `trash_rel`
/// is not inside a trash dir.
pub fn trash_display_name(trash_rel: &str) -> Option<String> {
    let (entry, rest) = trash_entry_parts(trash_rel)?;
    Some(match rest {
        None => original_name_from_trash(entry),
        Some(rest) => rest.rsplit('/').next().unwrap_or(rest).to_string(),
    })
}

/// Best-effort original name: trash files are `{unix}-{name}` or `{unix}-{n}-{name}`.
pub fn original_name_from_trash(trash_name: &str) -> String {
    let Some((first, rest)) = trash_name.split_once('-') else {
        return trash_name.to_string();
    };
    if !first.chars().all(|c| c.is_ascii_digit()) {
        return trash_name.to_string();
    }
    if let Some((maybe_n, original)) = rest.split_once('-')
        && maybe_n.chars().all(|c| c.is_ascii_digit())
        && !maybe_n.is_empty()
    {
        return original.to_string();
    }
    rest.to_string()
}

/// List a directory inside the drive's trash — the `.luna-trash` API
/// alias, at any depth. Trash is never indexed or listing-cached, so this
/// is always a fresh `read_dir`. A drive with nothing deleted has no
/// trash dir at all: the root then lists as empty rather than "not found".
pub fn list_trash_dir(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
) -> Result<Vec<FileEntry>, FilesError> {
    list_trash_dir_at(&drive_root(conn, drive_id)?, rel)
}

/// [`list_trash_dir`] for a drive row already in hand.
pub fn list_trash_dir_at(drive: &DriveRow, rel: &str) -> Result<Vec<FileEntry>, FilesError> {
    let root = PathBuf::from(&drive.mount_point);
    let rel = canonical_rel(rel)?;
    // The API alias only: a raw `{prefix}-trash` name would list entries
    // with no origin-based filtering at all.
    if !is_trash_api(&rel) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "not found",
        )));
    }
    let rel = real_rel(&root, &rel).into_owned();
    if !is_trash_rel(&rel) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "not found",
        )));
    }
    let dir = match resolve_child(&root, rel.as_ref()) {
        Ok(dir) => dir,
        Err(luna_core::path::PathError::NotFound(_)) => {
            let is_root =
                crate::drives::layout::Layout::detect(&root).is_some_and(|l| rel == l.trash_name());
            if is_root {
                return Ok(Vec::new());
            }
            return Err(FilesError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "not found",
            )));
        }
        Err(e) => return Err(FilesError::Path(e)),
    };
    if !dir.is_dir() {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotADirectory,
            "not a directory",
        )));
    }
    read_dir_entries_in(
        &dir,
        &crate::private::children_of(&root, &rel),
        crate::private::boundary_for(&root, &rel).is_some(),
    )
}

/// List items sitting in the drive's `{prefix}-trash` dir (test-only).
#[cfg(test)]
pub fn list_trash(
    conn: &rusqlite::Connection,
    drive_id: &str,
) -> Result<Vec<TrashEntry>, FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let Some(layout) = crate::drives::layout::Layout::detect(&root) else {
        return Ok(Vec::new());
    };
    let trash = layout.trash_dir(&root);
    if !trash.exists() {
        return Ok(Vec::new());
    }
    let entries = read_dir_entries_in(
        &trash,
        &crate::private::children_of(&root, &layout.trash_name()),
        false,
    )?;
    Ok(entries
        .into_iter()
        .map(|entry| {
            let meta = read_trash_meta(&root, &entry.name).unwrap_or_default();
            TrashEntry {
                original_path: meta.original_path,
                name: entry.name,
                kind: entry.kind,
                size: entry.size,
                modified: entry.modified,
                // A private row repathed into trash marks it; so does
                // provenance recorded for an ordinary child of a private
                // folder, whose protection no live row still describes.
                private: entry.private || !meta.private_owner.is_empty(),
            }
        })
        .collect())
}

/// Every `trash_meta` row for the drive rooted at `drive_root`:
/// trash entry name → its provenance.
pub fn trash_meta_map(drive_root: &Path) -> std::collections::HashMap<String, TrashMeta> {
    let Ok(conn) = crate::drives::drive_db::open(drive_root) else {
        return Default::default();
    };
    let Ok(mut stmt) = conn
        .prepare("SELECT entry_name, original_path, private_owner, private_path FROM trash_meta")
    else {
        return Default::default();
    };
    stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            TrashMeta {
                original_path: row.get(1)?,
                private_owner: row.get(2)?,
                private_path: row.get(3)?,
            },
        ))
    })
    .map(|rows| rows.filter_map(|r| r.ok()).collect())
    .unwrap_or_default()
}

/// The private boundary recorded for a trash path, if the entry it belongs
/// to was inside a private folder (or was one) when deleted. Survives the
/// boundary's row later moving or disappearing.
pub fn trash_private_meta(
    conn: &rusqlite::Connection,
    drive_id: &str,
    trash_rel: &str,
) -> Result<Option<TrashMeta>, FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    // Provenance answers through the `.luna-trash` alias only — a raw
    // `{prefix}-trash` name must not hand the API another spelling.
    let Ok(trash_rel) = canonical_rel(trash_rel) else {
        return Ok(None);
    };
    if !is_trash_api(&trash_rel) {
        return Ok(None);
    }
    let trash_rel = real_rel(&root, &trash_rel);
    let Some((entry_name, _rest)) = trash_entry_parts(&trash_rel) else {
        return Ok(None);
    };
    Ok(read_trash_meta(&root, entry_name).filter(|m| !m.private_owner.is_empty()))
}

/// Whether `rel` is the `.luna-trash` API alias root or a path inside it.
/// Real `{prefix}-trash` names are covered by [`is_trash_rel`].
pub fn is_trash_api(rel: &str) -> bool {
    rel == TRASH_API_ALIAS || rel.starts_with(&format!("{}/", TRASH_API_ALIAS))
}

/// Drop origin metadata for a top-level trash entry that left trash through
/// a raw move (jobs engine, `move_rel`). Restore and purge handle their own
/// metadata; nested paths keep the entry's meta — it still owns the rest.
pub fn forget_trash_entry(conn: &rusqlite::Connection, drive_id: &str, api_rel: &str) {
    let Ok(drive) = drive_root(conn, drive_id) else {
        return;
    };
    let root = PathBuf::from(&drive.mount_point);
    let Ok(api_rel) = canonical_rel(api_rel) else {
        return;
    };
    if !is_trash_api(&api_rel) {
        return;
    }
    let real = real_rel(&root, &api_rel);
    if let Some((entry, None)) = trash_entry_parts(&real) {
        remove_trash_meta(&root, entry);
    }
}

/// The leaf name a trash path lands under when copied or moved out — the
/// original basename for top-level entries (the `{nonce}-` prefix is
/// storage noise), the real leaf name for paths deeper inside a trashed
/// folder. `None` for non-trash paths.
pub fn trash_api_leaf(
    conn: &rusqlite::Connection,
    drive_id: &str,
    api_rel: &str,
) -> Result<Option<String>, FilesError> {
    let api_rel = canonical_rel(api_rel)?;
    // The origin metadata holds the true name — a rename in trash retitles
    // the meta while the on-disk name keeps its `{nonce}-` prefix.
    if let Ok(Some(origin)) = trash_original_path(conn, drive_id, &api_rel)
        && let Some(leaf) = origin.rsplit('/').next()
        && !leaf.is_empty()
    {
        return Ok(Some(leaf.to_string()));
    }
    let real = real_rel_path(conn, drive_id, &api_rel)?;
    // A raw `{prefix}-trash` name is never a leaf source: the API alias is
    // the only spelling that maps an entry to its origin.
    if is_trash_rel(&real) && !is_trash_api(&api_rel) {
        return Ok(None);
    }
    Ok(trash_display_name(&real))
}

/// `{nonce}-entry` → display leaf for every top-level trash entry. Copies
/// and archives out of the trash root rename their children so the
/// storage prefix never leaves the drive.
pub fn trash_top_level_names(
    conn: &rusqlite::Connection,
    drive_id: &str,
) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    let Ok(drive) = drive_root(conn, drive_id) else {
        return map;
    };
    let root = PathBuf::from(&drive.mount_point);
    let meta = trash_meta_map(&root);
    let Some(layout) = crate::drives::layout::Layout::detect(&root) else {
        return map;
    };
    let Ok(read) = std::fs::read_dir(layout.trash_dir(&root)) else {
        return map;
    };
    let private = crate::private::children_of(&root, &layout.trash_name());
    for entry in read.flatten() {
        let Some(disk) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let name = private.get(&disk).map_or(disk, |i| i.name().to_string());
        let leaf = meta
            .get(&name)
            .and_then(|m| m.original_path.rsplit('/').next())
            .map(str::to_string)
            .unwrap_or_else(|| original_name_from_trash(&name));
        map.insert(name, leaf);
    }
    map
}

/// Split a real `{prefix}-trash/...` rel path into its top-level trash
/// entry name and the path inside that entry (if any).
fn trash_entry_parts(trash_rel: &str) -> Option<(&str, Option<&str>)> {
    if !is_trash_rel(trash_rel) {
        return None;
    }
    let after_root = trash_rel.split_once('/')?.1;
    if after_root.is_empty() {
        return None;
    }
    match after_root.split_once('/') {
        Some((entry, rest)) => Some((entry, Some(rest))),
        None => Some((after_root, None)),
    }
}

/// Drive-relative path the trashed item came from, if metadata exists.
/// `trash_rel` must use the `.luna-trash` API alias — a raw
/// `{prefix}-trash` name never answers — and may point inside a trashed
/// folder: a nested path inherits its top-level entry's origin (`docs`
/// trashed → `docs/sub/file` is the origin of `.luna-trash/{entry}/sub/file`).
pub fn trash_original_path(
    conn: &rusqlite::Connection,
    drive_id: &str,
    trash_rel: &str,
) -> Result<Option<String>, FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let trash_rel = canonical_rel(trash_rel)?;
    if !is_trash_api(&trash_rel) {
        return Ok(None);
    }
    let trash_rel = real_rel(&root, &trash_rel);
    let Some((entry_name, rest)) = trash_entry_parts(&trash_rel) else {
        return Ok(None);
    };
    Ok(read_trash_meta(&root, entry_name).map(|meta| match rest {
        Some(rest) => format!("{}/{rest}", meta.original_path),
        None => meta.original_path,
    }))
}

/// Make the folders in `parent_rel` that do not exist yet, top-down. Returns
/// the parent's real path and the api-relative paths of the folders made, so
/// a failed restore can take them back out.
///
/// A missing folder that is a private item (or sits in a private boundary)
/// is never made back as a plain folder. That case reports the folder as not
/// found, as it did before folders were made again.
fn make_missing_parents(
    root: &Path,
    parent_rel: &str,
) -> Result<(PathBuf, Vec<String>), FilesError> {
    let mut made: Vec<String> = Vec::new();
    let mut so_far = String::new();
    for seg in parent_rel.split('/').filter(|s| !s.is_empty() && *s != ".") {
        so_far = if so_far.is_empty() {
            seg.to_string()
        } else {
            format!("{so_far}/{seg}")
        };
        match resolve_child(root, &so_far) {
            Ok(path) if path.is_dir() => {}
            Ok(_) => {
                remove_made_folders(root, &made);
                return Err(FilesError::Io(std::io::Error::from(
                    std::io::ErrorKind::NotADirectory,
                )));
            }
            Err(luna_core::path::PathError::NotFound(_)) => {
                let private_here = crate::private::item_at(root, &so_far).is_some()
                    || crate::private::boundary_for(root, &so_far).is_some();
                if private_here {
                    remove_made_folders(root, &made);
                    return Err(FilesError::Path(luna_core::path::PathError::NotFound(
                        std::io::Error::from(std::io::ErrorKind::NotFound),
                    )));
                }
                if let Err(e) = std::fs::create_dir(root.join(&so_far)) {
                    remove_made_folders(root, &made);
                    return Err(FilesError::Io(e));
                }
                made.push(so_far.clone());
            }
            Err(e) => {
                remove_made_folders(root, &made);
                return Err(FilesError::Path(e));
            }
        }
    }
    match resolve_child(root, parent_rel) {
        Ok(parent) => Ok((parent, made)),
        Err(e) => {
            remove_made_folders(root, &made);
            Err(FilesError::Path(e))
        }
    }
}

/// Take back folders [`make_missing_parents`] made, deepest first. Only
/// empty folders are removed, so nothing that landed in them is lost.
fn remove_made_folders(root: &Path, made: &[String]) {
    for rel in made.iter().rev() {
        let _ = std::fs::remove_dir(root.join(rel));
    }
}

/// Move an item out of trash onto the same drive (atomic rename).
/// `trash_rel` must use the `.luna-trash` API alias — a raw
/// `{prefix}-trash` name would relocate any entry with no origin check.
/// `dest_rel` is the destination path including the restored file name.
pub fn restore_from_trash(
    conn: &rusqlite::Connection,
    drive_id: &str,
    trash_rel: &str,
    dest_rel: &str,
) -> Result<(), FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let trash_api = canonical_rel(trash_rel)?;
    let dest_rel = canonical_rel(dest_rel)?;
    let trash_rel = real_rel(&root, &trash_api);
    // Only whole top-level entries restore — a nested move-out would orphan
    // the parent's trash_meta (its original path is still needed to put the
    // rest back).
    if !is_trash_api(&trash_api)
        || trash_entry_parts(&trash_rel).is_none_or(|(_, rest)| rest.is_some())
    {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a trash item",
        )));
    }
    if is_trash_rel(&dest_rel)
        || is_internal_temp(&dest_rel)
        || rel_resolves_to_internal_temp(&root, &dest_rel)
        || dest_rel == TRASH_API_ALIAS
        || dest_rel.starts_with(&format!("{TRASH_API_ALIAS}/"))
    {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "cannot restore into trash",
        )));
    }
    let src = resolve_child(&root, trash_rel.as_ref())?;
    // Destination does not exist yet, so jail the parent (which must) and join
    // a safe file name. resolve_child() requires an existing path.
    let dest_path = Path::new(&dest_rel);
    let dest_name = dest_path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| {
            FilesError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "invalid restore name",
            ))
        })?;
    let dest_name = safe_name(dest_name)?;
    let parent_rel = dest_path
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    // A private item keeps its `.luna-` disk name; its real name must be
    // free of plain and private items alike.
    let dest_real = dest_rel.as_str();
    let private_leaf = crate::private::disk_leaf(&root, &trash_rel);
    if crate::private::item_at(&root, dest_real).is_some()
        || (private_leaf.is_some() && resolve_child(&root, dest_real).is_ok())
    {
        return Err(already_exists());
    }
    // The folders the item came from may be gone by now. Make them again so
    // the item goes back where it was.
    let (parent, made) = make_missing_parents(&root, &parent_rel)?;
    let dest = parent.join(private_leaf.as_deref().unwrap_or(&dest_name));
    // No-replace move: a concurrent restore to the same name gets
    // AlreadyExists instead of silently clobbering the earlier winner.
    if let Err(e) = rename_noreplace_with_checked_fallback(&src, &dest) {
        remove_made_folders(&root, &made);
        return Err(FilesError::Io(e));
    }
    if let Err(e) = crate::private::repath(&root, &trash_rel, dest_real) {
        let _ = rename_noreplace_with_checked_fallback(&dest, &src);
        remove_made_folders(&root, &made);
        return Err(FilesError::Db(e));
    }
    for rel in &made {
        note_write(conn, drive_id, rel);
    }
    // A private item's disk name carries no extension, so use the restored
    // name to decide whether this is a form and to name its files folder.
    let from_name = if private_leaf.is_some() {
        dest_name.to_string()
    } else {
        trash_entry_name(&trash_rel)
            .unwrap_or(&dest_name)
            .to_string()
    };
    // Checked companion move, as on rename: an answers database or uploads
    // folder already standing at the restored name is not this form's, so
    // it refuses the restore instead of attaching the orphan. The document
    // and its private row go back to Trash, whose metadata removal below
    // is only reached once the companions landed.
    let (moved_companions, companion_result) =
        crate::api::forms::repath_form_files_named_checked_strict_recording(
            &root, &src, &from_name, &root, &dest, &dest_name,
        );
    if let Err(e) = companion_result {
        for (dest_companion, src_companion) in moved_companions.iter().rev() {
            if let Err(undo) = rename_noreplace_with_checked_fallback(dest_companion, src_companion)
            {
                tracing::warn!(error = %undo, from = %dest_companion.display(), to = %src_companion.display(), "could not return a form companion after a failed restore");
            }
        }
        if let Err(pe) = crate::private::repath(&root, dest_real, &trash_rel) {
            tracing::warn!(error = %pe, "could not return a private row after a failed restore");
        }
        let _ = rename_noreplace_with_checked_fallback(&dest, &src);
        remove_made_folders(&root, &made);
        for rel in &made {
            note_write(conn, drive_id, rel);
        }
        return Err(FilesError::Io(e));
    }
    if let Some(parent) = dest.parent()
        && let Ok(dir) = std::fs::File::open(parent)
    {
        let _ = dir.sync_all();
    }
    if let Some(entry_name) = trash_entry_name(&trash_rel) {
        remove_trash_meta(&root, entry_name);
    }
    note_write(conn, drive_id, &dest_rel);
    note_write(conn, drive_id, &trash_rel);
    Ok(())
}

/// Permanently remove one item that is already in the drive's trash dir.
/// `trash_rel` must use the `.luna-trash` API alias — a raw
/// `{prefix}-trash` name would delete any entry with no origin check.
pub fn purge_trash(
    conn: &rusqlite::Connection,
    drive_id: &str,
    trash_rel: &str,
) -> Result<(), FilesError> {
    // Convert the entry's on-disk proof of a landed move into a durable row
    // before it is removed, so a later replay still owes the cleanup.
    note_landed_cleanups_for_purge(conn, drive_id, trash_rel, None)?;
    purge_trash_at(&drive_root(conn, drive_id)?, drive_id, trash_rel)
}

/// As [`purge_trash`], but refuses with [`source_identity_refused`]
/// when the entry `trash_rel` resolves to is not the pinned entry
/// `expected_identity`: a replacement swapped into the trash entry
/// after the caller validated the source is left standing instead
/// of being purged. `None` keeps the plain behaviour.
pub fn purge_trash_expecting_identity(
    conn: &rusqlite::Connection,
    drive_id: &str,
    trash_rel: &str,
    expected_identity: Option<(u64, u64)>,
) -> Result<(), FilesError> {
    note_landed_cleanups_for_purge(conn, drive_id, trash_rel, None)?;
    purge_trash_at_expecting_identity(
        &drive_root(conn, drive_id)?,
        drive_id,
        trash_rel,
        expected_identity,
    )
}

/// [`purge_trash`] for a drive row already in hand, so the (possibly long)
/// delete runs without the database lock. Callers hold the drive's mutation
/// lock instead.
pub fn purge_trash_at(drive: &DriveRow, drive_id: &str, trash_rel: &str) -> Result<(), FilesError> {
    purge_trash_at_expecting_identity(drive, drive_id, trash_rel, None)
}

/// One-shot test swaps for the purge race: registered by the trash
/// entry's on-disk path, taken after the entry has been validated and
/// the private-descendant scan has run, just before the entry is
/// quarantined for deletion. The swap replaces the validated entry
/// at its path with a replacement built elsewhere, standing in for
/// an entry changed in that interval.
#[cfg(test)]
static TEST_PURGE_SWAPS: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<PathBuf, PathBuf>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

#[cfg(test)]
pub fn register_test_purge_swap(validated: &Path, replacement: &Path) {
    let key = std::fs::canonicalize(validated).unwrap_or_else(|_| validated.to_path_buf());
    TEST_PURGE_SWAPS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(key, replacement.to_path_buf());
}

#[cfg(test)]
fn take_test_purge_swap(validated: &Path) -> Option<PathBuf> {
    let mut swaps = TEST_PURGE_SWAPS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(replacement) = swaps.remove(validated) {
        return Some(replacement);
    }
    let canonical = std::fs::canonicalize(validated).ok()?;
    swaps.remove(&canonical)
}

/// Test-only one-shot delete failures for the purge quarantine:
/// registered by the validated trash entry path, taken when the
/// quarantined entry is about to be deleted. The delete then fails
/// without removing anything, standing in for a directory whose
/// contents the daemon cannot remove, so only restoring the
/// quarantined remainder to the trash path keeps it reachable by a
/// retried purge.
#[cfg(test)]
static TEST_PURGE_DELETE_FAILURES: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashSet<PathBuf>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashSet::new()));

#[cfg(test)]
pub fn register_test_purge_delete_failure(validated: &Path) {
    let key = std::fs::canonicalize(validated).unwrap_or_else(|_| validated.to_path_buf());
    TEST_PURGE_DELETE_FAILURES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(key);
}

#[cfg(test)]
fn take_test_purge_delete_failure(validated: &Path) -> bool {
    let mut failures = TEST_PURGE_DELETE_FAILURES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if failures.remove(validated) {
        return true;
    }
    match std::fs::canonicalize(validated) {
        Ok(canonical) => failures.remove(&canonical),
        Err(_) => false,
    }
}

/// A fresh quarantine folder for one purge, inside the drive's trash
/// folder so the rename into it stays on the same filesystem and the
/// folder itself is a Luna-owned name no listing shows. Creation is
/// exclusive, so two purges cannot share one, and the name carries
/// the process, a timestamp, a counter and the entry's inode, so a
/// replacement swapped in at the old path cannot guess where the
/// validated entry was carried.
fn purge_quarantine_dir(
    root: &Path,
    entry_path: &Path,
    identity: (u64, u64),
) -> Result<PathBuf, FilesError> {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let layout = crate::drives::layout::Layout::detect(root);
    let parent = match &layout {
        Some(layout) => layout.trash_dir(root),
        None => entry_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| root.to_path_buf()),
    };
    std::fs::create_dir_all(&parent).map_err(FilesError::Io)?;
    for _ in 0..64 {
        let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let stem = match &layout {
            Some(layout) => format!(
                "{}-purge-{}-{nanos}-{n}-{}",
                layout.prefix(),
                std::process::id(),
                identity.1
            ),
            None => format!(
                ".luna-purge-{}-{nanos}-{n}-{}",
                std::process::id(),
                identity.1
            ),
        };
        let candidate = parent.join(stem);
        match std::fs::create_dir(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(FilesError::Io(e)),
        }
    }
    Err(FilesError::Io(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "could not quarantine the entry",
    )))
}

/// [`purge_trash_at`] refusing a pinned-identity mismatch on the
/// resolved entry before anything is removed (see
/// [`purge_trash_expecting_identity`]).
pub(crate) fn purge_trash_at_expecting_identity(
    drive: &DriveRow,
    drive_id: &str,
    trash_rel: &str,
    expected_identity: Option<(u64, u64)>,
) -> Result<(), FilesError> {
    let root = PathBuf::from(&drive.mount_point);
    let trash_api = canonical_rel(trash_rel)?;
    if !is_trash_api(&trash_api) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a trash item",
        )));
    }
    let trash_rel = real_rel(&root, &trash_api);
    let Some((entry_name, rest)) = trash_entry_parts(&trash_rel) else {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a trash item",
        )));
    };
    // A pinned purge resolves without following any symlink, exactly as
    // a pinned trash move does: a symlink at the trash entry pointing
    // at the pinned entry elsewhere in the drive must refuse here
    // instead of passing the identity check on its target and purging
    // that entry out of its other location.
    let path = if expected_identity.is_some() {
        resolve_pinned_child(&root, trash_rel.as_ref())?
    } else {
        resolve_child(&root, trash_rel.as_ref())?
    };
    // A pinned entry that vanished between the resolve and this
    // final check is an identity refusal, exactly as a missing path
    // at the resolve is: the pinned entry is no longer there.
    let meta = std::fs::symlink_metadata(&path).map_err(|e| {
        if expected_identity.is_some() && e.kind() == std::io::ErrorKind::NotFound {
            source_identity_error()
        } else {
            FilesError::Io(e)
        }
    })?;
    ensure_expected_identity(&meta, expected_identity)?;
    let recorded_identity = entry_identity(&meta);
    if meta.is_dir() {
        let held = private_inside(&root, &trash_rel);
        if !held.is_empty() {
            return Err(FilesError::HoldsPrivate(held));
        }
    }
    #[cfg(test)]
    if let Some(replacement) = take_test_purge_swap(&path) {
        if std::fs::symlink_metadata(&path)
            .map(|meta| meta.is_dir())
            .unwrap_or(false)
        {
            std::fs::remove_dir_all(&path).expect("test purge swap removes the validated entry");
        } else {
            let _ = std::fs::remove_file(&path);
        }
        std::fs::rename(&replacement, &path).expect("test purge swap installs the replacement");
    }
    // Deleting by pathname from here was never safe: the scan above
    // takes time, and an entry swapped in at this path during it would
    // be the one a recursive remove took. Quarantine first instead:
    // rename whatever now stands at the path into a fresh folder only
    // this purge knows, verify that entry is still the validated one,
    // and delete only the quarantined entry. A replacement carried
    // into quarantine by mistake is put back at the path it was taken
    // from and the purge refuses; the entry now standing at the path
    // is never the one deleted.
    let Some(leaf) = path.file_name().map(|name| name.to_os_string()) else {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a trash item",
        )));
    };
    let quarantine_dir = purge_quarantine_dir(&root, &path, recorded_identity)?;
    let quarantined = quarantine_dir.join(&leaf);
    if let Err(e) = rename_noreplace_with_checked_fallback(&path, &quarantined) {
        let _ = std::fs::remove_dir(&quarantine_dir);
        return Err(FilesError::Io(e));
    }
    let quarantined_meta = std::fs::symlink_metadata(&quarantined).map_err(FilesError::Io)?;
    if quarantined_meta.file_type().is_symlink()
        || entry_identity(&quarantined_meta) != recorded_identity
    {
        if let Err(e) = rename_noreplace_with_checked_fallback(&quarantined, &path) {
            tracing::warn!(error = %e, from = %quarantined.display(), to = %path.display(), "could not return a replacement entry after a refused purge");
        } else {
            let _ = std::fs::remove_dir(&quarantine_dir);
        }
        return Err(source_identity_error());
    }
    // Where the item was before it was trashed — its preview cache is keyed
    // by that path, not the trash path. Read only now, from the verified
    // quarantined entry's own record, and before the entry's trash_meta
    // row is removed below.
    let origin = read_trash_meta(&root, entry_name).map(|meta| match rest {
        Some(rest) => format!("{}/{rest}", meta.original_path),
        None => meta.original_path,
    });
    #[cfg(test)]
    let deletion = if take_test_purge_delete_failure(&path) {
        Err(std::io::Error::other("test purge delete failure"))
    } else if quarantined_meta.is_dir() {
        std::fs::remove_dir_all(&quarantined)
    } else {
        std::fs::remove_file(&quarantined)
    };
    #[cfg(not(test))]
    let deletion = if quarantined_meta.is_dir() {
        std::fs::remove_dir_all(&quarantined)
    } else {
        std::fs::remove_file(&quarantined)
    };
    if let Err(e) = deletion {
        // The delete failed, possibly partway through a directory:
        // whatever remains sits in the quarantine folder, which no
        // retry at the trash path can reach. Put the remainder back
        // at the trash path it was quarantined from, so the entry
        // stays listed in Trash and a retried purge can reach it
        // again; the original delete error still reaches the caller.
        match rename_noreplace_with_checked_fallback(&quarantined, &path) {
            Ok(()) => {
                let _ = std::fs::remove_dir(&quarantine_dir);
            }
            Err(restore_error) => {
                tracing::warn!(error = %restore_error, from = %quarantined.display(), to = %path.display(), "could not return a quarantined entry after a failed purge delete");
            }
        }
        return Err(FilesError::Io(e));
    }
    if !quarantined_meta.is_dir() {
        // A form's files folder and answers database go with it. They are
        // companions of the entry at its trash path, so they are removed
        // by that path's name, not the quarantined one.
        crate::api::forms::remove_form_files(&root, &path);
    }
    let _ = std::fs::remove_dir(&quarantine_dir);
    crate::private::remove_under(&root, &trash_rel).map_err(FilesError::Db)?;
    // Only a whole top-level entry owns a trash_meta row — purging a child
    // inside a trashed folder must leave the entry's origin intact so the
    // rest still restores to the right place.
    if rest.is_none() {
        remove_trash_meta(&root, entry_name);
    }
    note_write_at(drive, drive_id, &trash_rel);
    if let Some(origin) = origin.filter(|path| !path.is_empty()) {
        if meta.is_dir() {
            crate::photos::remove_previews_under(&root, drive_id, &origin);
        } else {
            crate::photos::remove_previews(&root, drive_id, &origin);
        }
    }
    Ok(())
}

/// Create a directory at `rel`. The parent must already exist. Never overwrites.
pub fn mkdir(conn: &rusqlite::Connection, drive_id: &str, rel: &str) -> Result<(), FilesError> {
    mkdir_as(conn, drive_id, rel, None)
}

/// Record a new private item at `rel` before its disk entry exists. `None`
/// owner means a plain item. A name already taken (plain or private) is
/// `AlreadyExists`, so nothing says which kind it clashed with.
fn begin_private(
    root: &Path,
    rel: &str,
    plain_path: &Path,
    owner: Option<&str>,
) -> Result<bool, FilesError> {
    let Some(owner) = owner else {
        return Ok(false);
    };
    if std::fs::symlink_metadata(plain_path).is_ok() || crate::private::item_at(root, rel).is_some()
    {
        return Err(already_exists());
    }
    crate::private::create(root, rel, owner).map_err(FilesError::Db)?;
    Ok(true)
}

/// [`mkdir`], making the folder private to `private_owner` when given.
pub fn mkdir_as(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    private_owner: Option<&str>,
) -> Result<(), FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let rel = canonical_rel(rel)?;
    if rel.is_empty() {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "cannot create the drive root",
        )));
    }
    if is_internal_temp(&rel)
        || rel_resolves_to_internal_temp(&root, &rel)
        || rel.split('/').next() == Some(TRASH_API_ALIAS)
    {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "that name is reserved for Luna",
        )));
    }
    let path = resolve_for_create_nofollow(&root, &rel)?;
    // Reject creating more than one missing component (parent must exist).
    let parent = path.parent().ok_or_else(|| {
        FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "no parent",
        ))
    })?;
    if !parent.is_dir() {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "parent folder does not exist",
        )));
    }
    if let Some(leaf) = rel.rsplit('/').next() {
        fsrules::rules_at(&root)
            .check_name(leaf)
            .map_err(FilesError::from)?;
    }
    let private = begin_private(&root, &rel, &path, private_owner)?;
    let path = if private {
        resolve_for_create_nofollow(&root, &rel)?
    } else {
        path.clone()
    };
    match std::fs::create_dir(&path) {
        Ok(()) => {
            if let Ok(dir) = std::fs::File::open(parent) {
                let _ = dir.sync_all();
            }
            note_write(conn, drive_id, &rel);
            Ok(())
        }
        Err(e) => {
            if private {
                let _ = crate::private::remove(&root, &rel);
            }
            Err(FilesError::Io(e))
        }
    }
}

/// Create an empty file at `rel`. The parent must already exist. Never overwrites.
/// Files are never private items — only folders are; a file inside a
/// private folder is protected by the folder's boundary.
pub fn create(conn: &rusqlite::Connection, drive_id: &str, rel: &str) -> Result<(), FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let rel = canonical_rel(rel)?;
    if rel.is_empty() {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "cannot create at the drive root without a name",
        )));
    }
    let leaf = rel.rsplit_once('/').map(|(_, name)| name).unwrap_or(&rel);
    let _ = safe_name(leaf)?;
    if is_internal_temp(&rel) || rel_resolves_to_internal_temp(&root, &rel) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "that name is reserved for Luna",
        )));
    }
    let path = resolve_for_create_nofollow(&root, &rel)?;
    // Reject creating more than one missing component (parent must exist).
    let parent = path.parent().ok_or_else(|| {
        FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "no parent",
        ))
    })?;
    if !parent.is_dir() {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "parent folder does not exist",
        )));
    }
    fsrules::rules_at(&root)
        .check_name(leaf)
        .map_err(FilesError::from)?;
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(file) => {
            let _ = file.sync_all();
            if let Ok(dir) = std::fs::File::open(parent) {
                let _ = dir.sync_all();
            }
            note_write(conn, drive_id, &rel);
            Ok(())
        }
        Err(e) => Err(FilesError::Io(e)),
    }
}

/// Whether the entry just renamed to `dest` now makes a logical
/// name in its parent folder answer to the wrong entry. This runs
/// after the rename landed, so the kernel has assigned any
/// generated VFAT short alias for the new leaf: the folded-name
/// preflight in [`rename`] compares listed names and cannot see an
/// alias that exists only as a kernel short name, so a plain
/// file's new short alias can answer to a private sibling's
/// logical name (the sibling sits under an opaque disk name, so
/// no listed name folds onto the alias), or a private item's new
/// logical name can be answered by a plain sibling's alias. Each
/// logical name is looked up raw in the parent folder itself and
/// compared by identity with the renamed entry: its own logical
/// leaf should not resolve to any other entry, and no other
/// private sibling's logical name should resolve to it. The
/// source item itself is excluded, so a capitals-only rename of a
/// private leaf is not its own collision.
fn renamed_dest_parent_clash(
    root: &Path,
    parent: &Path,
    dest: &Path,
    logical_parent: &str,
    logical_leaf: &str,
    exclude_path: &str,
) -> bool {
    let Ok(dest_meta) = std::fs::symlink_metadata(dest) else {
        return false;
    };
    let dest_identity = entry_identity(&dest_meta);
    if let Ok(raw_meta) = std::fs::symlink_metadata(parent.join(logical_leaf))
        && entry_identity(&raw_meta) != dest_identity
    {
        return true;
    }
    crate::private::children_of(root, logical_parent)
        .values()
        .any(|item| {
            item.path.as_str() != exclude_path
                && std::fs::symlink_metadata(parent.join(item.name()))
                    .is_ok_and(|meta| entry_identity(&meta) == dest_identity)
        })
}

/// Whether a form companion just renamed to `companion_dest` now
/// makes a name in its parent folder answer to the wrong entry.
/// This is [`renamed_dest_parent_clash`] for companion destinations,
/// which run after that document check: the kernel assigns a
/// generated VFAT short alias when an answers database or uploads
/// folder lands at its new long Luna-owned name, and that alias
/// answering to a private sibling's logical name (or to the
/// document's new logical leaf) would leave two entries answering
/// to one logical name while the rename commits on. Companion
/// destinations are Luna-owned names rather than logical names, so
/// the check compares the companion's own disk leaf, the document's
/// new logical leaf, and every private sibling's logical name
/// (excluding the source item itself, whose row still carries its
/// old path until the repath that follows a clean check), each
/// looked up raw in the parent folder by identity with the
/// companion entry. Callers roll the recorded companion renames
/// back on a clash, through the same undo path as a failed commit.
fn renamed_companion_parent_clash(
    root: &Path,
    parent: &Path,
    companion_dest: &Path,
    logical_parent: &str,
    logical_leaf: &str,
    exclude_path: &str,
) -> bool {
    let Ok(companion_meta) = std::fs::symlink_metadata(companion_dest) else {
        return false;
    };
    let companion_identity = entry_identity(&companion_meta);
    let companion_parent = companion_dest.parent().unwrap_or(parent);
    // The document's new logical leaf must not resolve to the
    // companion (its generated alias answering to the leaf the
    // document itself now answers to).
    if let Ok(raw_meta) = std::fs::symlink_metadata(companion_parent.join(logical_leaf))
        && entry_identity(&raw_meta) == companion_identity
    {
        return true;
    }
    // The companion's own disk name must resolve to the companion
    // itself, never to a different entry answering to that name.
    if let Some(disk_leaf) = companion_dest.file_name().and_then(|name| name.to_str())
        && let Ok(raw_meta) = std::fs::symlink_metadata(companion_parent.join(disk_leaf))
        && entry_identity(&raw_meta) != companion_identity
    {
        return true;
    }
    // No private sibling's logical name may resolve to the
    // companion (the companion's generated alias answering to the
    // sibling's logical name).
    crate::private::children_of(root, logical_parent)
        .values()
        .any(|item| {
            item.path.as_str() != exclude_path
                && std::fs::symlink_metadata(companion_parent.join(item.name()))
                    .is_ok_and(|meta| entry_identity(&meta) == companion_identity)
        })
}

/// Rename a file or folder within its current directory. Never overwrites.
/// Trash items rename too: a top-level entry keeps its generated `{nonce}-`
/// prefix on disk (the trash_meta key stays stable) while the rename
/// retitles what it restores as; deeper paths rename like anywhere else.
pub fn rename(
    conn: &rusqlite::Connection,
    drive_id: &str,
    rel: &str,
    new_name: &str,
) -> Result<(), FilesError> {
    let new_name = safe_name(new_name)?;
    // A `.part`-style or `.luna-*` leaf mints a file no listing can ever
    // show — rename is a create, so it holds the same bar as mkdir/create.
    if is_internal_temp(&new_name) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "that name is reserved for Luna",
        )));
    }
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let api_rel = canonical_rel(rel)?;
    let rel = real_rel(&root, &api_rel).into_owned();
    // A staged form's companions sit at a Trash candidate named for the
    // original path. Renaming the form (or a parent folder) before its move is
    // resolved would strand them there. The delete guard covers Trash moves;
    // an ordinary rename needs the same check. Compare the real path, which
    // is how staging rows record their source.
    if form_delete_staging_pending(conn, drive_id, &rel, None)? {
        return Err(form_staging_busy());
    }
    // Trash items are only reachable through the `.luna-trash` alias, where
    // caps resolve the entry to its origin. A raw `{prefix}-trash` name
    // would retitle ANY user's trash entry with no origin check at all.
    if is_trash_rel(&rel) && !is_trash_api(&api_rel) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "not found",
        )));
    }
    if (is_internal_temp(&rel) || rel_resolves_to_internal_temp(&root, &rel)) && !is_trash_rel(&rel)
    {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "not found",
        )));
    }
    // The trash root itself is the drive's own dir — it can't be renamed.
    if is_trash_rel(&rel) && trash_entry_parts(&rel).is_none() {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "can't rename the trash itself",
        )));
    }
    // Resolve the stored source before the rename moves it: share rows
    // store the long stored name, while the request may name the entry
    // through a kernel alias (a VFAT short name) or another casing.
    // Repathing from the request spelling would miss those rows and
    // strand them at the vacated path. Identity resolution comes
    // first, then the listing lookup, then the followed stored
    // spelling: the disk move below follows a symlink leaf or
    // ancestor to its entry, so its stored name is the rename's
    // source for every row this rename rekeys. A source that resolves
    // to none of these keeps the request spelling, as before.
    // Subjects store API paths, so a trash item goes back through the
    // alias.
    let stored_rel = resolve_stored_logical(&root, &rel)
        .or_else(|| actual_logical_rel(&root, &rel))
        .or_else(|| resolve_stored_logical_following(&root, &rel))
        .unwrap_or_else(|| rel.clone());
    // A top-level Trash entry's prefix and metadata key come from the
    // stored source above, never the request spelling: through a kernel
    // alias (a VFAT short name) the request entry is a different string,
    // the metadata lookup under it misses, and the rename would succeed
    // without preserving the entry's restore origin.
    let top_entry = match trash_entry_parts(&stored_rel) {
        Some((entry, None)) => Some(entry.to_string()),
        _ => None,
    };
    let stored_api_rel = if is_trash_api(&api_rel) {
        match stored_rel.split_once('/') {
            Some((_, rest)) => format!("{TRASH_API_ALIAS}/{rest}"),
            None => api_rel.clone(),
        }
    } else {
        stored_rel.clone()
    };
    let path = resolve_child(&root, rel.as_ref())?;
    let parent = path.parent().ok_or_else(|| {
        FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "no parent",
        ))
    })?;
    let dest_name = match top_entry.as_deref() {
        Some(entry) => {
            let orig = original_name_from_trash(entry);
            let prefix = &entry[..entry.len().saturating_sub(orig.len())];
            format!("{prefix}{new_name}")
        }
        None => new_name.clone(),
    };
    // The stored disk path of the source, captured while the entry
    // still sits there: the companion move below runs after the disk
    // rename, and a request spelling carried by `path` can be a kernel
    // alias (a VFAT short name whose leaf lacks the form suffix), so
    // deriving the source companions from it would miss the answers
    // and uploads named for the stored long name.
    let stored_source_disk =
        stored_disk_path_for_validated(&root, &path).unwrap_or_else(|| path.clone());
    // A private item keeps its `.luna-` disk entry; only its real name
    // changes. Either way the new name must be free of plain and private
    // items alike. Both private endpoints are the stored logical
    // paths: private rows key on the stored spelling, so a rename
    // through a kernel alias must repath them (and roll them back)
    // from `stored_rel`, never from the request spelling in `rel`,
    // or a renamed folder's private descendants would stay keyed
    // under the vacated path while their disk entries moved with it.
    let private_leaf = crate::private::disk_leaf(&root, &stored_rel);
    let parent_real = stored_rel.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
    let new_real = crate::photos::photos_indexer::join_rel(parent_real, &dest_name);
    if crate::private::item_at(&root, &new_real).is_some() {
        return Err(already_exists());
    }
    let rules = fsrules::rules_at(&root);
    rules.check_name(&new_name).map_err(FilesError::from)?;
    // On a case-insensitive drive a private sibling whose name folds
    // to the destination leaf blocks this rename too: private items
    // sit on disk under opaque names, so the exact-spelling item
    // check above (and the disk move below) can never see the
    // collision, and the rename would create a logical name folding
    // onto the sibling. Compare through the drive's own name fold,
    // as WebDAV does; the source item itself is excluded so a
    // capitals-only rename of a private leaf is not its own collision.
    if rules.case_insensitive {
        let folded = rules.name_key(&dest_name);
        if crate::private::children_of(&root, &parent_real)
            .values()
            .any(|item| item.path != stored_rel && rules.name_key(item.name()) == folded)
        {
            return Err(already_exists());
        }
    }
    let dest = parent.join(private_leaf.as_deref().unwrap_or(&dest_name));
    let mut case_only_rename = false;
    if private_leaf.is_none()
        && rules.case_insensitive
        && fsrules::is_case_only_change(&path, &dest)
    {
        // exFAT answers "taken" because the new spelling finds this very
        // entry, so a capitals-only rename takes its own path.
        fsrules::rename_case_only(&path, &dest).map_err(FilesError::Io)?;
        case_only_rename = true;
    } else if private_leaf.is_some() {
        if resolve_child(&root, &new_real).is_ok() {
            return Err(already_exists());
        }
    } else {
        // No-replace move keeps the never-overwrites contract honest under
        // concurrency; plain rename(2) would silently overwrite.
        rename_noreplace_with_checked_fallback(&path, &dest).map_err(FilesError::Io)?;
    }
    // Return any companions this rename moved, the private row and the
    // document itself to their source paths. A commit step that refuses
    // after the rename landed (a companion path already taken, or the
    // grant repath failing and its savepoint restoring the old rows) must
    // not leave the form at the new path while the rows point at the old.
    // A private repath that succeeded is reversed here, not only for a
    // private leaf: a shared folder carries private descendants whose
    // rows follow the folder name, and skipping them would strand
    // those rows at the new name while the folder goes back.
    let undo_rename = |moved_companions: &[(PathBuf, PathBuf)], private_repathed: bool| {
        for (dest_companion, src_companion) in moved_companions.iter().rev() {
            if let Err(e) = rename_noreplace_with_checked_fallback(dest_companion, src_companion) {
                tracing::warn!(error = %e, from = %dest_companion.display(), to = %src_companion.display(), "could not return a form companion after a failed rename");
            }
        }
        if private_repathed && let Err(e) = crate::private::repath(&root, &new_real, &stored_rel) {
            tracing::warn!(error = %e, "could not return a private row after a failed rename");
        }
        if private_leaf.is_some() {
            // A private item never moved on disk; only its row did.
        } else if case_only_rename {
            // Back to the stored source disk path, not the request
            // spelling in `path`: a short-name alias there would
            // recreate the entry under the literal alias name while
            // the rows point at the stored long name.
            if let Err(e) = fsrules::rename_case_only(&dest, &stored_source_disk) {
                tracing::warn!(error = %e, "could not return a renamed form after a failed rename");
            }
        } else if let Err(e) = rename_noreplace_with_checked_fallback(&dest, &stored_source_disk) {
            tracing::warn!(error = %e, "could not return a renamed form after a failed rename");
        }
    };
    // The rename has landed, so the kernel has assigned any
    // generated short alias for the new leaf. The folded-name
    // preflight above compares listed names only and cannot see
    // that alias: a plain file's new alias answering to a private
    // sibling's logical name would leave two entries answering to
    // one logical name. Check the destination parent now, before
    // any companion or row moves, and return the entry through
    // the same undo path those later failures use.
    if renamed_dest_parent_clash(&root, parent, &dest, &parent_real, &dest_name, &stored_rel) {
        undo_rename(&[], false);
        return Err(already_exists());
    }
    // Checked companion move: an answers database or uploads folder already
    // standing at the destination name refuses the rename even when this
    // form has no companions of its own, instead of attaching the orphan.
    // This runs before the private row is repathed, so the source
    // companion path is captured while that row still names the old
    // logical name: a private form keeps one opaque disk name at both
    // endpoints, and resolving its uploads folder after the row moved
    // would name the new folder for both ends and strand the old one.
    // The source endpoint is the stored disk path and stored source
    // name captured before the rename, not the request spelling: a
    // VFAT short name for a form lacks the `.lunaform` suffix, so
    // deciding companionship from it would leave the answers and
    // uploads behind while reporting success.
    let (moved_companions, companion_result) =
        crate::api::forms::repath_form_files_named_checked_strict_recording(
            &root,
            &stored_source_disk,
            stored_rel.rsplit('/').next().unwrap_or(&stored_rel),
            &root,
            &dest,
            &dest_name,
        );
    if let Err(e) = companion_result {
        undo_rename(&moved_companions, false);
        return Err(FilesError::Io(e));
    }
    // The companion renames have landed, so the kernel has assigned
    // any generated short alias for each companion destination. The
    // document check above ran before any companion moved and
    // cannot see an alias a companion destination introduces:
    // check every recorded destination now, before the private row
    // repaths and the rename commits, and return the companions
    // and the document through the same undo path on a clash.
    if moved_companions.iter().any(|(dest_companion, _)| {
        renamed_companion_parent_clash(
            &root,
            parent,
            dest_companion,
            &parent_real,
            &dest_name,
            &stored_rel,
        )
    }) {
        undo_rename(&moved_companions, false);
        return Err(already_exists());
    }
    let private_repathed = match crate::private::repath(&root, &stored_rel, &new_real) {
        Ok(()) => true,
        Err(e) => {
            // A private item never moved on disk; anything else did. The
            // companions this rename carried and the document are due
            // back: the failed repath left its rows where they were.
            undo_rename(&moved_companions, false);
            return Err(FilesError::Db(e));
        }
    };
    if let Ok(dir) = std::fs::File::open(parent) {
        let _ = dir.sync_all();
    }
    // Shares follow the file: member and link rows keep pointing at the
    // renamed subject (and anything under it, for folders). Subjects store
    // API paths, so repath with the `.luna-trash` form for trash items,
    // and from the stored source resolved before the rename (above),
    // never from the request spelling alone.
    let parent_rel = stored_api_rel
        .rsplit_once('/')
        .map(|(p, _)| p)
        .unwrap_or("");
    let new_rel = crate::photos::photos_indexer::join_rel(parent_rel, &dest_name);
    if let Err(e) = crate::access::repath_subjects(conn, drive_id, &stored_api_rel, &new_rel) {
        // The savepoint inside the repath restored the old grant rows, so
        // the document, its companions and any private row must go back to
        // the old path they still describe.
        undo_rename(&moved_companions, private_repathed);
        return Err(FilesError::Db(e));
    }
    // A top-level entry's origin retitles with it: `docs/old` trashed and
    // renamed to `new` restores as `docs/new`.
    if let Some(old_entry) = top_entry
        && let Some(mut meta) = read_trash_meta(&root, &old_entry)
    {
        let orig_parent = meta
            .original_path
            .rsplit_once('/')
            .map(|(p, _)| p)
            .unwrap_or("");
        meta.original_path = crate::photos::photos_indexer::join_rel(orig_parent, &new_name);
        write_trash_meta(&root, &dest_name, &meta)?;
        remove_trash_meta(&root, &old_entry);
    }
    note_write(conn, drive_id, &api_rel);
    Ok(())
}

/// Move `from_rel` to `to_rel` (full destination path, leaf included) within
/// one drive. Same-filesystem rename only, never overwrites. Cross-device
/// copy+trash lives in the jobs engine; in-drive moves always rename.
pub fn move_rel(
    conn: &rusqlite::Connection,
    drive_id: &str,
    from_rel: &str,
    to_rel: &str,
) -> Result<(), FilesError> {
    let drive = drive_root(conn, drive_id)?;
    let root = PathBuf::from(&drive.mount_point);
    let api_from = canonical_rel(from_rel)?;
    let api_to = canonical_rel(to_rel)?;
    let from_rel = real_rel(&root, &api_from).into_owned();
    let to_rel = real_rel(&root, &api_to).into_owned();
    // As with an ordinary rename, moving a staged form (or the folder that
    // holds it) would leave its answers at the old Trash candidate. The
    // staging row records real paths, so check the resolved source here.
    if form_delete_staging_pending(conn, drive_id, &from_rel, None)? {
        return Err(form_staging_busy());
    }
    // Trash items may move out — into trash stays impossible (a delete is
    // what puts things there). Trash sources only arrive through the `.luna-trash` alias, where caps map
    // the entry to its origin: a raw `{prefix}-trash` name would relocate
    // any user's entry with no origin check.
    if is_trash_rel(&from_rel) && !is_trash_api(&api_from) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "not found",
        )));
    }
    if ((is_internal_temp(&from_rel) || rel_resolves_to_internal_temp(&root, &from_rel))
        && !is_trash_rel(&from_rel))
        || is_internal_temp(&to_rel)
        || rel_resolves_to_internal_temp(&root, &to_rel)
        || (is_trash_rel(&from_rel) && trash_entry_parts(&from_rel).is_none())
    {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "that name is reserved for Luna",
        )));
    }
    let from = resolve_child(&root, &from_rel)?;
    // Reject moving a folder into itself before resolving the destination.
    if to_rel == from_rel || to_rel.starts_with(&format!("{from_rel}/")) {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "can't move an item into itself",
        )));
    }
    let to = resolve_for_create_nofollow(&root, &to_rel)?;
    let to_parent = to.parent().ok_or_else(|| {
        FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "no parent",
        ))
    })?;
    if !to_parent.is_dir() {
        return Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "destination folder does not exist",
        )));
    }
    if let Some(leaf) = to_rel.rsplit('/').next() {
        fsrules::rules_at(&root)
            .check_name(leaf)
            .map_err(FilesError::from)?;
    }
    // A private item keeps its `.luna-` disk name wherever it lands; the
    // real destination name must be free of plain and private items alike.
    let to = match crate::private::disk_leaf(&root, &from_rel) {
        Some(leaf) => {
            if resolve_child(&root, &to_rel).is_ok() {
                return Err(already_exists());
            }
            to.with_file_name(leaf)
        }
        None => to,
    };
    if crate::private::item_at(&root, &to_rel).is_some() {
        return Err(already_exists());
    }
    match try_rename_move(&from, &to)? {
        true => {
            // Return any companions this move carried, the private row and
            // the document itself to their source paths when a later commit
            // step refuses, so the grant rows the savepoint restored to the
            // old path are truthful about where the item actually is.
            let undo_move = |moved_companions: &[(PathBuf, PathBuf)], private_repathed: bool| {
                for (dest_companion, src_companion) in moved_companions.iter().rev() {
                    if let Err(e) =
                        rename_noreplace_with_checked_fallback(dest_companion, src_companion)
                    {
                        tracing::warn!(error = %e, from = %dest_companion.display(), to = %src_companion.display(), "could not return a form companion after a failed move");
                    }
                }
                if private_repathed
                    && let Err(e) = crate::private::repath(&root, &to_rel, &from_rel)
                {
                    tracing::warn!(error = %e, "could not return a private row after a failed move");
                }
                if let Err(e) = rename_noreplace_with_checked_fallback(&to, &from) {
                    tracing::warn!(error = %e, "could not return a moved form after a failed move");
                }
            };
            // Checked companion move: an answers database or uploads folder
            // already standing at the destination refuses the move even when
            // this form has no companions of its own. This runs before the
            // private row is repathed, so the source companion path is
            // captured while that row still names the old logical name: a
            // private form keeps one opaque disk name at both endpoints,
            // and resolving its uploads folder after the row moved would
            // name the new folder for both ends and strand the old one.
            let (moved_companions, companion_result) =
                crate::api::forms::repath_form_files_named_checked_strict_recording(
                    &root,
                    &from,
                    from_rel.rsplit('/').next().unwrap_or(&from_rel),
                    &root,
                    &to,
                    to_rel.rsplit('/').next().unwrap_or(&to_rel),
                );
            if let Err(e) = companion_result {
                undo_move(&moved_companions, false);
                return Err(FilesError::Io(e));
            }
            let private_repathed = match crate::private::repath(&root, &from_rel, &to_rel) {
                Ok(()) => true,
                Err(e) => {
                    undo_move(&moved_companions, false);
                    return Err(FilesError::Db(e));
                }
            };
            // Shares follow the file to its new location: API paths, so a
            // link on a trash item points at wherever it lands.
            if let Err(e) = crate::access::repath_subjects(conn, drive_id, &api_from, &api_to) {
                undo_move(&moved_companions, private_repathed);
                return Err(FilesError::Db(e));
            }
            // An item leaving trash loses its origin metadata.
            if let Some((entry, None)) = trash_entry_parts(&from_rel) {
                remove_trash_meta(&root, entry);
            }
            note_write(conn, drive_id, &api_from);
            note_write(conn, drive_id, &api_to);
            Ok(())
        }
        false => Err(FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::CrossesDevices,
            "can't move across filesystems",
        ))),
    }
}

/// Temp upload path inside `dir` on the drive `drive_id` — named inside the
/// drive's `.luna-<uuid>` namespace so it can never clash with a user file.
pub fn temp_path(
    conn: &rusqlite::Connection,
    drive_id: &str,
    dir: &Path,
) -> Result<PathBuf, FilesError> {
    let drive = drive_root(conn, drive_id)?;
    temp_path_at(Path::new(&drive.mount_point), dir)
}

/// [`temp_path`] for callers that already hold the drive's mount point.
pub fn temp_path_at(root: &Path, dir: &Path) -> Result<PathBuf, FilesError> {
    let layout = crate::drives::layout::Layout::detect(root).ok_or_else(|| {
        FilesError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "drive is not adopted",
        ))
    })?;
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Ok(dir.join(format!(
        "{}-upload.{}.{nonce}",
        layout.prefix(),
        std::process::id()
    )))
}

#[cfg(test)]
mod tests;

pub mod content;
pub mod dav;
mod dav_fs;
pub mod forwarding;
pub mod fsrules;
pub mod index;
pub mod recents;
pub mod search;
pub mod search_indexer;
pub mod search_rank;
pub mod uploads;

#[cfg(test)]
mod restore_folder_tests {
    use super::*;

    fn drive_dir() -> (tempfile::TempDir, rusqlite::Connection, String) {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        let id = "drive-restore";
        let root = dir.path().join("drive");
        std::fs::create_dir_all(&root).unwrap();
        let marker = luna_core::marker::Marker::new(id, "Test");
        let prefix = luna_core::marker::pick_prefix(&root).unwrap();
        crate::drives::drive_db::create(&root, &marker, &prefix).unwrap();
        db::upsert_drive(
            &conn,
            id,
            "Test",
            "as_is",
            "ext4",
            "sdz",
            root.to_str().unwrap(),
        )
        .unwrap();
        (dir, conn, id.into())
    }

    #[test]
    fn restore_recreates_folders_that_are_gone() {
        let (_dir, conn, id) = drive_dir();
        let root = PathBuf::from(&db::get_drive(&conn, &id).unwrap().unwrap().mount_point);
        mkdir(&conn, &id, "Docs").unwrap();
        mkdir(&conn, &id, "Docs/2024").unwrap();
        std::fs::write(root.join("Docs/2024/a.txt"), b"a").unwrap();
        let trash_rel = delete_to_trash(&conn, &id, "Docs/2024").unwrap();
        // The folder the item came from is gone now.
        delete_to_trash(&conn, &id, "Docs").unwrap();
        assert!(!root.join("Docs").exists());

        restore_from_trash(&conn, &id, &trash_rel, "Docs/2024").unwrap();

        assert!(root.join("Docs").is_dir());
        assert_eq!(std::fs::read(root.join("Docs/2024/a.txt")).unwrap(), b"a");
    }

    #[test]
    fn a_failed_restore_takes_back_the_folders_it_made() {
        let (_dir, conn, id) = drive_dir();
        let root = PathBuf::from(&db::get_drive(&conn, &id).unwrap().unwrap().mount_point);
        std::fs::write(root.join("note.txt"), b"n").unwrap();
        let trash_rel = delete_to_trash(&conn, &id, "note.txt").unwrap();
        // A file where the destination's parent folder should go.
        std::fs::write(root.join("Blocked"), b"x").unwrap();

        assert!(restore_from_trash(&conn, &id, &trash_rel, "Blocked/note.txt").is_err());
        assert!(root.join("Blocked").is_file());
        assert!(root.join(real_rel(&root, &trash_rel).as_ref()).exists());
    }

    fn exfat_drive() -> (tempfile::TempDir, rusqlite::Connection, String, PathBuf) {
        let (dir, conn, id) = drive_dir();
        let root = PathBuf::from(&db::get_drive(&conn, &id).unwrap().unwrap().mount_point);
        fsrules::force_rules_for_tests(
            &root,
            fsrules::FsRules {
                reserved_chars: true,
                case_insensitive: true,
                max_file: None,
            },
        );
        (dir, conn, id, root)
    }

    fn bad_name_of(e: FilesError) -> Option<fsrules::NameProblem> {
        match e {
            FilesError::Io(io) => fsrules::problem_of(&io).cloned(),
            _ => None,
        }
    }

    #[test]
    fn exfat_refuses_reserved_characters_before_creating_anything() {
        let (_dir, conn, id, root) = exfat_drive();
        let e = create(&conn, &id, "a:b.txt").unwrap_err();
        assert!(matches!(
            bad_name_of(e),
            Some(fsrules::NameProblem::Char { ch: ':', .. })
        ));
        assert!(mkdir(&conn, &id, "what?").is_err());
        create(&conn, &id, "ok.txt").unwrap();
        let e = rename(&conn, &id, "ok.txt", "no|pipe.txt").unwrap_err();
        assert!(bad_name_of(e).is_some());
        assert!(root.join("ok.txt").exists());
        mkdir(&conn, &id, "Dir").unwrap();
        let e = move_rel(&conn, &id, "ok.txt", "Dir/q*.txt").unwrap_err();
        assert!(bad_name_of(e).is_some());
        assert!(root.join("ok.txt").exists());
    }

    #[test]
    fn a_drive_that_takes_every_character_still_does() {
        let (_dir, conn, id) = drive_dir();
        create(&conn, &id, "a:b.txt").unwrap();
    }

    fn stage(op: &str, id: &str, path: &str, conn: &rusqlite::Connection) {
        note_trash_form_staging_state(conn, op, id, path, path, "1-rsvp.lunaform", None, None, &[])
            .unwrap();
    }

    #[test]
    fn staging_journal_matches_alternate_capitals_on_exfat() {
        let (_dir, conn, id, _root) = exfat_drive();
        stage("op-case", &id, "Docs/Rsvp.LunaForm", &conn);
        assert!(
            form_delete_staging_pending(&conn, &id, "docs/rsvp.lunaform", None).unwrap(),
            "a differently capitalized form is the same entry on exFAT"
        );
        assert!(
            form_delete_staging_pending(&conn, &id, "DOCS", None).unwrap(),
            "a differently capitalized parent still covers staged answers"
        );
        assert!(
            !form_delete_staging_pending(&conn, &id, "docs/rsvp.lunaform", Some("op-case"))
                .unwrap(),
            "the owning operation can retry its own form"
        );
        // The drive's name fold merges the Greek sigma spellings (U+03C3
        // and U+03C2) plain lowercase keeps apart, so a sigma-spelled
        // request still finds a form staged under final sigma.
        stage("op-sigma", &id, "docs/\u{3c2}ecret.lunaform", &conn);
        assert!(
            form_delete_staging_pending(&conn, &id, "Docs/\u{3c3}ecret.lunaform", None).unwrap(),
            "a sigma spelling is the same entry as final sigma on exFAT"
        );
        assert!(
            form_delete_staging_pending(&conn, &id, "DOCS", None).unwrap(),
            "the parent folder still covers staged answers under either sigma"
        );
    }

    #[test]
    fn staging_journal_keeps_exact_case_on_ext4() {
        let (_dir, conn, id) = drive_dir();
        stage("op-case", &id, "Docs/Rsvp.LunaForm", &conn);
        assert!(
            !form_delete_staging_pending(&conn, &id, "docs/rsvp.lunaform", None).unwrap(),
            "ext4 keeps two names that differ only in capitals apart"
        );
        assert!(form_delete_staging_pending(&conn, &id, "Docs/Rsvp.LunaForm", None).unwrap());
    }

    /// On a filesystem that exposes short names (VFAT/FAT), a subject
    /// stored under the generated 8.3 spelling names the same entry as
    /// the long name being trashed, so the inode fallback captures it.
    /// The hard link here stands in for that short name on the
    /// case-sensitive test host: the kernel resolves both spellings to
    /// the one entry.
    #[test]
    fn trash_capture_takes_a_short_name_alias_on_short_name_drives() {
        let (_dir, conn, id) = drive_dir();
        let root = PathBuf::from(db::get_drive(&conn, &id).unwrap().unwrap().mount_point);
        fsrules::force_rules_for_tests(&root, fsrules::FsRules::for_fs("vfat"));
        std::fs::write(root.join("longname.txt"), b"note").unwrap();
        std::fs::hard_link(root.join("longname.txt"), root.join("LONGNA~1.TXT")).unwrap();
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "g-alias".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: id.clone(),
                path: "LONGNA~1.TXT".into(),
                album_id: String::new(),
                user_id: "sam".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        db::insert_access_link(
            &conn,
            &db::AccessLinkRow {
                id: "l-alias".into(),
                token_hash: "hash-alias".into(),
                token: String::new(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: id.clone(),
                path: "LONGNA~1.TXT".into(),
                album_id: String::new(),
                caps: crate::access::CAP_VIEW,
                password_hash: String::new(),
                expires_at: None,
                created_by: "test".into(),
                created_at: 1,
            },
        )
        .unwrap();

        let captured = capture_trash_subjects(&conn, &id, &root, "longname.txt").unwrap();
        assert!(
            captured.members.contains(&"g-alias".to_string()),
            "the short-name spelling captures its member grant: {:?}",
            captured.members
        );
        assert!(
            captured.links.contains(&"l-alias".to_string()),
            "the short-name spelling captures its share link: {:?}",
            captured.links
        );
    }

    /// A subject that resolves live to a different entry is not captured
    /// by the name fold, even when the fold equates its name with the
    /// trashed item's stored path (the Greek sigma spellings). The fold
    /// fallback is only for subjects that do not resolve live.
    #[test]
    fn trash_capture_does_not_take_a_different_live_entry_by_name_fold() {
        let (_dir, conn, id, root) = exfat_drive();
        std::fs::write(root.join("\u{3c2}ecret.txt"), b"trashed").unwrap();
        std::fs::write(root.join("\u{3c3}ecret.txt"), b"live").unwrap();
        for (grant_id, path) in [
            ("g-trashed", "\u{3c2}ecret.txt"),
            ("g-live", "\u{3c3}ecret.txt"),
        ] {
            db::insert_access_member(
                &conn,
                &db::AccessMemberRow {
                    id: grant_id.into(),
                    subject_kind: crate::access::KIND_PATH.into(),
                    drive_id: id.clone(),
                    path: path.into(),
                    album_id: String::new(),
                    user_id: "sam".into(),
                    caps: crate::access::CAP_VIEW,
                    created_by: "test".into(),
                },
            )
            .unwrap();
        }

        let captured = capture_trash_subjects(&conn, &id, &root, "\u{3c2}ecret.txt").unwrap();
        assert!(
            captured.members.contains(&"g-trashed".to_string()),
            "the trashed entry's own grant is captured: {:?}",
            captured.members
        );
        assert!(
            !captured.members.contains(&"g-live".to_string()),
            "a different live entry is not captured by name fold: {:?}",
            captured.members
        );
    }

    /// A delete through a non-ASCII case alias (the two Greek sigma
    /// spellings, written here as escapes) must capture grants
    /// stored under the stored spelling. The listing lookup is
    /// ASCII-only, so resolving the target by listing alone leaves
    /// the requested spelling in place and then mistakes the grant
    /// stored spelling for a distinct live entry, skipping the
    /// revocation. The symlink stands in for the filesystem
    /// resolving the alias spelling to the one entry on this host:
    /// a hard link would instead be a second stored directory
    /// entry, which is a distinct surviving name (see the fuseblk
    /// hard link test below), not an alias spelling. Where the host
    /// filesystem already resolves the alias, the alias path names
    /// the same entry and no second entry is made.
    #[test]
    fn trash_capture_takes_stored_spelling_grants_when_deleted_through_non_ascii_alias() {
        let (_dir, conn, id, root) = exfat_drive();
        let stored_file = root.join("\u{3c2}ecret.txt");
        std::fs::write(&stored_file, b"trashed").unwrap();
        let alias = root.join("\u{3c3}ecret.txt");
        if std::fs::symlink_metadata(&alias).is_err() {
            std::os::unix::fs::symlink(&stored_file, &alias).unwrap();
        }
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "g-stored".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: id.clone(),
                path: "\u{3c2}ecret.txt".into(),
                album_id: String::new(),
                user_id: "sam".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();
        db::insert_access_link(
            &conn,
            &db::AccessLinkRow {
                id: "l-stored".into(),
                token_hash: "hash-stored".into(),
                token: String::new(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: id.clone(),
                path: "\u{3c2}ecret.txt".into(),
                album_id: String::new(),
                caps: crate::access::CAP_VIEW,
                password_hash: String::new(),
                expires_at: None,
                created_by: "test".into(),
                created_at: 1,
            },
        )
        .unwrap();
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "g-other".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: id.clone(),
                path: "other.txt".into(),
                album_id: String::new(),
                user_id: "sam".into(),
                caps: crate::access::CAP_VIEW,
                created_by: "test".into(),
            },
        )
        .unwrap();

        let captured = capture_trash_subjects(&conn, &id, &root, "\u{3c3}ecret.txt").unwrap();
        assert!(
            captured.members.contains(&"g-stored".to_string()),
            "the grant stored under the stored spelling is captured: {:?}",
            captured.members
        );
        assert!(
            captured.links.contains(&"l-stored".to_string()),
            "the link stored under the stored spelling is captured: {:?}",
            captured.links
        );
        assert!(
            !captured.members.contains(&"g-other".to_string()),
            "an unrelated grant is not captured: {:?}",
            captured.members
        );
    }

    /// On a `fuseblk` drive the exFAT rules also cover NTFS-3G,
    /// which supports distinct hard link names. Two fold-equal
    /// names sharing one inode are two stored entries there, so
    /// trashing one must capture only its own grants and leave the
    /// surviving name's grants in place. Same inode alone must not
    /// be treated as an alias: the stored directory entries differ.
    #[test]
    fn trash_capture_keeps_a_fold_equal_hard_link_name_on_fuseblk() {
        let (_dir, conn, id) = drive_dir();
        let root = PathBuf::from(db::get_drive(&conn, &id).unwrap().unwrap().mount_point);
        fsrules::force_rules_for_tests(&root, fsrules::FsRules::for_fs("fuseblk"));
        std::fs::write(root.join("keep.txt"), b"shared").unwrap();
        std::fs::hard_link(root.join("keep.txt"), root.join("KEEP.TXT")).unwrap();
        for (grant_id, path) in [("g-keep", "keep.txt"), ("g-survivor", "KEEP.TXT")] {
            db::insert_access_member(
                &conn,
                &db::AccessMemberRow {
                    id: grant_id.into(),
                    subject_kind: crate::access::KIND_PATH.into(),
                    drive_id: id.clone(),
                    path: path.into(),
                    album_id: String::new(),
                    user_id: "sam".into(),
                    caps: crate::access::CAP_VIEW,
                    created_by: "test".into(),
                },
            )
            .unwrap();
        }
        db::insert_access_link(
            &conn,
            &db::AccessLinkRow {
                id: "l-survivor".into(),
                token_hash: "hash-survivor".into(),
                token: String::new(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: id.clone(),
                path: "KEEP.TXT".into(),
                album_id: String::new(),
                caps: crate::access::CAP_VIEW,
                password_hash: String::new(),
                expires_at: None,
                created_by: "test".into(),
                created_at: 1,
            },
        )
        .unwrap();

        let captured = capture_trash_subjects(&conn, &id, &root, "keep.txt").unwrap();
        assert!(
            captured.members.contains(&"g-keep".to_string()),
            "the trashed name's own grant is captured: {:?}",
            captured.members
        );
        assert!(
            !captured.members.contains(&"g-survivor".to_string()),
            "the surviving hard link name keeps its grant: {:?}",
            captured.members
        );
        assert!(
            !captured.links.contains(&"l-survivor".to_string()),
            "the surviving hard link name keeps its link: {:?}",
            captured.links
        );
    }

    /// A grant listing that fails must reach the caller instead of
    /// handing back the ids captured so far: a delete that proceeded
    /// on a partial capture would leave the uncaptured grants active
    /// for whatever later occupies the path.
    #[test]
    fn trash_capture_propagates_a_grant_listing_failure() {
        let (_dir, conn, id) = drive_dir();
        let root = PathBuf::from(db::get_drive(&conn, &id).unwrap().unwrap().mount_point);
        std::fs::write(root.join("note.txt"), b"note").unwrap();
        conn.execute("DROP TABLE access_members", []).unwrap();

        assert!(
            capture_trash_subjects(&conn, &id, &root, "note.txt").is_err(),
            "a failed member listing is an error, not a partial capture"
        );
        assert!(
            trash_move_snapshot(&conn, &id, "note.txt").is_err(),
            "a receipt snapshot refuses to record a partial grant capture"
        );
    }
}

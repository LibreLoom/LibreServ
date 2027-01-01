//! SQLite file index — listings come from the index, not the spinning disk.
//!
//! Freshness has two guards: every Luna write that lands calls
//! [`forget_dir`] on the directories it touched, and any outside change
//! (WebDAV, a computer plugged into the drive) is caught by comparing each
//! directory's mtime — at nanosecond precision — with the indexed stamp.
//! Whole seconds would miss writes that land inside the filesystem's
//! timestamp granularity (one second on most filesystems, two on FAT32),
//! leaving files that exist on disk invisible to listings.
//! Search therefore reads SQLite only, which is the <50ms listing target.

use std::collections::{HashMap, HashSet, VecDeque};

use rusqlite::{Connection, OptionalExtension, params};

use crate::db;

use crate::files::container;
use crate::files::{FileEntry, FolderTotals};

/// Directory mtime as nanoseconds since the epoch — the freshness stamp the
/// index compares. Never truncate to seconds: a write that lands inside one
/// second of the last fill would otherwise look fresh forever.
pub fn dir_stamp(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

/// Drop the indexed state of one directory so the next listing re-reads it
/// from disk. Every Luna write calls this on the directories it touched —
/// the mtime check alone misses writes inside the filesystem's timestamp
/// granularity.
pub fn forget_dir(conn: &Connection, drive_id: &str, rel: &str) -> anyhow::Result<()> {
    delete_indexed_dir(conn, drive_id, rel)?;
    // Search reads the same rows, so have the background indexer re-read this
    // folder instead of waiting for someone to open it.
    crate::files::search_indexer::nudge_dir(drive_id, rel);
    Ok(())
}

fn delete_indexed_dir(conn: &Connection, drive_id: &str, rel: &str) -> anyhow::Result<()> {
    conn.execute(
        "DELETE FROM indexed_dirs WHERE drive_id = ?1 AND path = ?2",
        params![drive_id, rel],
    )?;
    Ok(())
}

/// Drop every indexed row under `rel` — the directory itself and its whole
/// subtree. Renames, deletes, and moves of a folder leave the old rows
/// unreachable by path, but forgetting them keeps `search` honest.
/// Bounds for "everything under `rel/`" as a range scan: `rel/` up to (not
/// including) `rel0`, since `0` is the character after `/`. Binary order, so
/// it rides the table's index — a `LIKE` would not, and would also match a
/// differently-cased sibling.
pub(crate) fn subtree_bounds(rel: &str) -> (String, String) {
    (format!("{rel}/"), format!("{rel}0"))
}

/// Forget the parent directory and the whole subtree under `rel` in a single
/// transaction, so a write costs one commit instead of two. Nudges the search
/// indexer for the parent like [`forget_dir`] does.
pub fn forget_write_paths(conn: &Connection, drive_id: &str, rel: &str) -> anyhow::Result<()> {
    let parent = rel.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
    let (begin, commit, rollback) = if conn.is_autocommit() {
        ("BEGIN IMMEDIATE", "COMMIT", "ROLLBACK")
    } else {
        (
            "SAVEPOINT forget_write_paths",
            "RELEASE forget_write_paths",
            "ROLLBACK TO forget_write_paths; RELEASE forget_write_paths",
        )
    };
    conn.execute_batch(begin)?;
    let result = delete_indexed_dir(conn, drive_id, parent)
        .and_then(|()| forget_dir_tree(conn, drive_id, rel));
    match result {
        Ok(()) => {
            if let Err(e) = conn.execute_batch(commit) {
                let _ = conn.execute_batch(rollback);
                return Err(e.into());
            }
            crate::files::search_indexer::nudge_dir(drive_id, parent);
            Ok(())
        }
        Err(e) => {
            let _ = conn.execute_batch(rollback);
            Err(e)
        }
    }
}

pub fn forget_dir_tree(conn: &Connection, drive_id: &str, rel: &str) -> anyhow::Result<()> {
    if rel.is_empty() {
        conn.execute(
            "DELETE FROM indexed_dirs WHERE drive_id = ?1",
            params![drive_id],
        )?;
        conn.execute(
            "DELETE FROM index_entries WHERE drive_id = ?1",
            params![drive_id],
        )?;
        return Ok(());
    }
    let (from, to) = subtree_bounds(rel);
    conn.execute(
        "DELETE FROM indexed_dirs
         WHERE drive_id = ?1 AND (path = ?2 OR (path >= ?3 AND path < ?4))",
        params![drive_id, rel, from, to],
    )?;
    conn.execute(
        "DELETE FROM index_entries
         WHERE drive_id = ?1 AND (parent = ?2 OR (parent >= ?3 AND parent < ?4))",
        params![drive_id, rel, from, to],
    )?;
    Ok(())
}

/// Bring one folder's rows in line with `entries`. Only names that are gone
/// are deleted and only new or changed rows are written: every written row
/// also rewrites its trigram postings in `index_fts`, so rewriting a whole
/// 10k-entry folder after one upload would be wasted work on a USB drive.
///
/// Atomic on its own, and nests inside a caller's batch transaction (see
/// [`scan_tree`]) as a savepoint.
#[derive(Debug, Default, Clone)]
pub struct IndexDelta {
    /// Entries whose listing row was inserted or changed, with their new
    /// drive-relative path.
    pub upserted: Vec<(String, FileEntry)>,
    /// Entries whose listing row went away, as drive-relative paths.
    pub removed: Vec<String>,
}

impl IndexDelta {
    pub fn is_empty(&self) -> bool {
        self.upserted.is_empty() && self.removed.is_empty()
    }

    pub fn extend(&mut self, other: Self) {
        self.upserted.extend(other.upserted);
        self.removed.extend(other.removed);
    }
}

#[derive(Debug, Default, Clone, Copy)]
pub struct TreeScan {
    pub visited: u64,
    /// True only when every folder was read and every batch was stored. A
    /// caller must not prune derived rows from an incomplete scan.
    pub complete: bool,
}

pub fn replace_dir(
    conn: &Connection,
    drive_id: &str,
    parent: &str,
    dir_mtime: i64,
    entries: &[FileEntry],
) -> anyhow::Result<()> {
    replace_dir_detailed(conn, drive_id, parent, dir_mtime, entries).map(|_| ())
}

/// [`replace_dir`], also returning the entries that were new or changed and
/// the names that vanished.
pub fn replace_dir_detailed(
    conn: &Connection,
    drive_id: &str,
    parent: &str,
    dir_mtime: i64,
    entries: &[FileEntry],
) -> anyhow::Result<(Vec<FileEntry>, Vec<String>)> {
    // On its own it takes the write lock up front: it reads before it
    // writes, and a deferred transaction that upgrades from a read lock gets
    // SQLITE_BUSY at once (no busy wait) while another connection commits.
    let (begin, commit, rollback) = if conn.is_autocommit() {
        ("BEGIN IMMEDIATE", "COMMIT", "ROLLBACK")
    } else {
        (
            "SAVEPOINT replace_dir",
            "RELEASE replace_dir",
            "ROLLBACK TO replace_dir; RELEASE replace_dir",
        )
    };
    conn.execute_batch(begin)?;
    match replace_dir_rows(conn, drive_id, parent, dir_mtime, entries) {
        Ok(delta) => {
            if let Err(e) = conn.execute_batch(commit) {
                let _ = conn.execute_batch(rollback);
                return Err(e.into());
            }
            Ok(delta)
        }
        Err(e) => {
            let _ = conn.execute_batch(rollback);
            Err(e)
        }
    }
}

fn replace_dir_rows(
    conn: &Connection,
    drive_id: &str,
    parent: &str,
    dir_mtime: i64,
    entries: &[FileEntry],
) -> anyhow::Result<(Vec<FileEntry>, Vec<String>)> {
    // Match rows against borrowed incoming names. Keep the original upsert
    // order if a caller supplied a name twice.
    let mut by_name = HashMap::with_capacity(entries.len());
    for (i, entry) in entries.iter().enumerate() {
        by_name
            .entry(entry.name.as_str())
            .and_modify(|index| *index = None)
            .or_insert(Some(i));
    }
    let mut changed = vec![true; entries.len()];
    let mut gone = Vec::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT name, kind, size, modified, hidden FROM index_entries
             WHERE drive_id = ?1 AND parent = ?2",
        )?;
        let mut rows = stmt.query(params![drive_id, parent])?;
        while let Some(row) = rows.next()? {
            let name = row.get_ref(0)?.as_str()?;
            match by_name.get(name) {
                None => gone.push(name.to_owned()),
                Some(None) => {}
                Some(Some(i)) => {
                    let entry = &entries[*i];
                    changed[*i] = row.get_ref(1)?.as_str().ok() != Some(entry.kind.as_str())
                        || row.get::<_, i64>(2).ok() != Some(entry.size as i64)
                        || row.get::<_, i64>(3).ok() != Some(entry.modified)
                        || row.get::<_, i64>(4).ok() != Some(entry.hidden as i64);
                }
            }
        }
    }
    drop(by_name);
    if !gone.is_empty() {
        let mut stmt = conn.prepare_cached(
            "DELETE FROM index_entries WHERE drive_id = ?1 AND parent = ?2 AND name = ?3",
        )?;
        for name in &gone {
            stmt.execute(params![drive_id, parent, name])?;
        }
    }
    if changed.contains(&true) {
        let mut stmt = conn.prepare_cached(
            // Upsert, not INSERT OR REPLACE: the search table's triggers
            // only see an update, never a silent replace. The WHERE skips
            // unchanged rows, so they keep their FTS postings untouched.
            "INSERT INTO index_entries
             (drive_id, parent, name, kind, size, modified, hidden)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT (drive_id, parent, name) DO UPDATE SET
               kind = excluded.kind, size = excluded.size,
               modified = excluded.modified, hidden = excluded.hidden
             WHERE kind IS NOT excluded.kind OR size IS NOT excluded.size
               OR modified IS NOT excluded.modified OR hidden IS NOT excluded.hidden",
        )?;
        for (entry, changed) in entries.iter().zip(&changed) {
            if !changed {
                continue;
            }
            stmt.execute(params![
                drive_id,
                parent,
                entry.name,
                entry.kind,
                entry.size as i64,
                entry.modified,
                entry.hidden as i64,
            ])?;
        }
    }
    let stored_mtime: Option<i64> = conn
        .prepare_cached("SELECT dir_mtime FROM indexed_dirs WHERE drive_id = ?1 AND path = ?2")?
        .query_row(params![drive_id, parent], |row| row.get(0))
        .optional()?;
    if stored_mtime != Some(dir_mtime) {
        conn.prepare_cached(
            "INSERT OR REPLACE INTO indexed_dirs (drive_id, path, dir_mtime, indexed_at)
             VALUES (?1, ?2, ?3, ?4)",
        )?
        .execute(params![drive_id, parent, dir_mtime, db::now_unix()])?;
    }
    let upserted = entries
        .iter()
        .zip(changed)
        .filter(|(_, changed)| *changed)
        .map(|(entry, _)| entry.clone())
        .collect();
    Ok((upserted, gone))
}

pub fn fresh_entries(
    conn: &Connection,
    drive_id: &str,
    parent: &str,
    dir_mtime: i64,
) -> Option<Vec<FileEntry>> {
    let indexed_mtime = indexed_mtime(conn, drive_id, parent);
    if indexed_mtime != Some(dir_mtime) {
        return None;
    }
    let mut stmt = conn
        .prepare_cached(
            "SELECT name, kind, size, modified, hidden FROM index_entries
             WHERE drive_id = ?1 AND parent = ?2 ORDER BY (kind = 'dir') DESC, name COLLATE NOCASE",
        )
        .ok()?;
    let rows = stmt
        .query_map(params![drive_id, parent], |row| {
            Ok(FileEntry {
                name: row.get(0)?,
                kind: row.get(1)?,
                size: row.get::<_, i64>(2)? as u64,
                modified: row.get(3)?,
                hidden: row.get::<_, i64>(4)? != 0,
                saving: false,
                save_failed: false,
                original_name: None,
                original_path: None,
                link_target: None,
                caps: String::new(),
                private: false,
                in_private: false,
            })
        })
        .ok()?;
    // A row for the Photos marker can survive from before the listing hid it.
    Some(
        rows.filter_map(|r| r.ok())
            .filter(|e| !crate::files::is_index_marker(&e.name))
            .collect(),
    )
}

fn indexed_mtime(conn: &Connection, drive_id: &str, path: &str) -> Option<i64> {
    conn.prepare_cached("SELECT dir_mtime FROM indexed_dirs WHERE drive_id = ?1 AND path = ?2")
        .ok()?
        .query_row(params![drive_id, path], |row| row.get(0))
        .ok()
}

/// Recursive folder totals served entirely from fresh index rows — no
/// directory scans. Every directory in the subtree must be indexed AND
/// still mtime-fresh; the first stale or missing directory returns `None`
/// and the caller falls back to a filesystem walk.
///
/// `include(dir_rel)` gates which directories contribute their entries, the
/// same lens [`crate::files::folder_totals`] uses — unreadable parents are
/// still descended so a deeper grant is not hidden by its ancestor.
pub fn folder_totals_indexed(
    conn: &Connection,
    root: &std::path::Path,
    drive_id: &str,
    rel: &str,
    include: &mut impl FnMut(&str) -> bool,
) -> Option<FolderTotals> {
    // Bounded like the filesystem walk: a huge dir count costs stats and
    // queries, so cap it and let the caller decide to walk instead.
    const MAX_DIRS: usize = 20_000;
    let mut totals = FolderTotals::default();
    let mut stack = vec![rel.trim_end_matches('/').to_string()];
    let mut seen_dirs = 0usize;
    while let Some(dir_rel) = stack.pop() {
        seen_dirs += 1;
        if seen_dirs > MAX_DIRS {
            return None;
        }
        // Fresh means the indexed mtime still matches the filesystem: a dir
        // whose mtime moved has entries the index cannot vouch for.
        let indexed = indexed_mtime(conn, drive_id, &dir_rel)?;
        let current = std::fs::metadata(root.join(crate::private::disk_rel(root, &dir_rel)))
            .map(|m| dir_stamp(&m))
            .unwrap_or(0);
        if indexed != current {
            return None;
        }
        let readable = include(&dir_rel);
        let mut stmt = conn
            .prepare_cached(
                "SELECT name, kind, size FROM index_entries WHERE drive_id = ?1 AND parent = ?2",
            )
            .ok()?;
        let mut rows = stmt.query(params![drive_id, dir_rel]).ok()?;
        while let Some(row) = rows.next().ok()? {
            let name = row.get_ref(0).ok()?.as_str().ok()?;
            let kind = row.get_ref(1).ok()?.as_str().ok()?;
            if crate::files::is_internal_temp(name)
                || crate::files::is_index_marker(name)
                || (!readable && kind != "dir")
            {
                continue;
            }
            let child = join_child(&dir_rel, name);
            // A private item counts only for people who may read it.
            let readable =
                readable && (!crate::private::is_item_at(root, &child) || include(&child));
            match kind {
                "dir" => {
                    if readable {
                        totals.dirs += 1;
                    }
                    stack.push(child);
                }
                "file" if readable => {
                    totals.files += 1;
                    totals.bytes += row.get::<_, i64>(2).ok()?.max(0) as u64;
                }
                _ if readable => totals.other += 1,
                _ => {}
            }
        }
    }
    // Every subdir checked out fresh — the count is final.
    totals.complete = true;
    Some(totals)
}

/// Bring one directory's index rows in line with the disk and return the
/// directories inside it (as drive-relative paths).
///
/// A directory whose mtime still matches its indexed stamp is trusted unless
/// `force` is set, and answers from the index without reading the disk. When
/// the contents did change, subfolders that vanished take their whole indexed
/// subtree with them. A missing drive root is an error, never "everything was
/// deleted".
pub fn sync_dir(
    conn: &Connection,
    drive_id: &str,
    root: &std::path::Path,
    rel: &str,
    force: bool,
) -> anyhow::Result<Vec<String>> {
    sync_dir_detailed(conn, drive_id, root, rel, force, &mut || true).map(|(children, _)| children)
}

/// [`sync_dir`], also returning what changed in the folder and its virtual
/// backup rows. `still_valid` is checked before the batch can commit, so a
/// drive that vanished or changed identity never gets its rows pruned.
pub fn sync_dir_detailed(
    conn: &Connection,
    drive_id: &str,
    root: &std::path::Path,
    rel: &str,
    force: bool,
    still_valid: &mut dyn FnMut() -> bool,
) -> anyhow::Result<(Vec<String>, IndexDelta)> {
    let read = read_dir_state(conn, drive_id, root, rel, force)?;
    let mut children = Vec::new();
    read.visit_children(|name| children.push(join_child(rel, name)));
    // A backup file is a file to the drive; its virtual tree is read here so
    // one folder refresh also refreshes the mail inside it.
    let containers = read.container_files(conn, drive_id, rel);
    let mut pending = vec![(rel.to_string(), read)];
    sync_containers(conn, drive_id, root, rel, &containers, &mut pending);
    let mut delta = IndexDelta::default();
    let ok = apply_batch_detailed(conn, drive_id, &mut pending, still_valid, &mut |batch| {
        delta.extend(batch)
    });
    if !ok {
        anyhow::bail!("drive index could not be saved");
    }
    Ok((children, delta))
}

/// What [`read_dir_state`] found for one folder, before anything is written.
enum DirRead {
    /// Still matches its indexed stamp: these are its subfolder names.
    Fresh(Vec<String>),
    /// No longer a folder on disk.
    Gone,
    /// Read from disk; `before` lists the subfolders the index had.
    Changed {
        mtime: i64,
        entries: Vec<FileEntry>,
        before: Vec<String>,
        /// True for a folder inside an email backup, where a message is a
        /// file that can still own a subtree (its attachments).
        nested_files: bool,
    },
}

impl DirRead {
    /// The folder's subfolders, as drive-relative paths.
    fn visit_children(&self, mut visit: impl FnMut(&str)) {
        match self {
            DirRead::Fresh(names) => names.iter().for_each(|name| visit(name)),
            DirRead::Gone => {}
            DirRead::Changed { entries, .. } => {
                for entry in entries.iter().filter(|e| e.kind == "dir") {
                    visit(&entry.name);
                }
            }
        }
    }

    /// Rough count of rows this folder will write, to bound a batch.
    fn weight(&self) -> usize {
        match self {
            DirRead::Changed { entries, .. } => entries.len() + 1,
            _ => 1,
        }
    }

    /// The email backups directly inside this folder. A fresh folder answers
    /// from the index; a changed one already has its listing in hand.
    fn container_files(&self, conn: &Connection, drive_id: &str, rel: &str) -> Vec<String> {
        match self {
            DirRead::Fresh(_) => indexed_container_files(conn, drive_id, rel),
            DirRead::Changed { entries, .. } => entries
                .iter()
                .filter(|entry| {
                    entry.kind == "file"
                        && !entry.name.starts_with('.')
                        && container::is_mailbak_name(&entry.name)
                })
                .map(|entry| entry.name.clone())
                .collect(),
            DirRead::Gone => Vec::new(),
        }
    }
}

fn join_child(rel: &str, name: &str) -> String {
    if rel.is_empty() {
        name.to_string()
    } else {
        format!("{rel}/{name}")
    }
}

/// The read half of [`sync_dir`]: DB reads and the disk listing, no writes,
/// so [`scan_tree`] can read folders without holding the write lock.
fn read_dir_state(
    conn: &Connection,
    drive_id: &str,
    root: &std::path::Path,
    rel: &str,
    force: bool,
) -> anyhow::Result<DirRead> {
    // Private folders sit on disk under their `.luna-` names, so the folder
    // is found there and its private children are listed under real names;
    // reading the real path or skipping the rows would index a listing
    // without them.
    let dir = if rel.is_empty() {
        root.to_path_buf()
    } else {
        root.join(crate::private::disk_rel(root, rel))
    };
    let meta = match std::fs::metadata(&dir) {
        Ok(meta) if meta.is_dir() => meta,
        _ if !root.is_dir() => anyhow::bail!("drive is not reachable"),
        _ => return Ok(DirRead::Gone),
    };
    let mtime = dir_stamp(&meta);
    let indexed = indexed_mtime(conn, drive_id, rel);
    let indexed_children = |conn: &Connection| -> anyhow::Result<Vec<String>> {
        let mut stmt = conn.prepare_cached(
            "SELECT name FROM index_entries
             WHERE drive_id = ?1 AND parent = ?2 AND kind = 'dir'",
        )?;
        let names = stmt
            .query_map(params![drive_id, rel], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(names)
    };
    if !force && indexed == Some(mtime) {
        return Ok(DirRead::Fresh(indexed_children(conn)?));
    }
    let before = if indexed.is_some() {
        indexed_children(conn)?
    } else {
        Vec::new()
    };
    let mut entries = crate::files::read_dir_entries_in(
        &dir,
        &crate::private::children_of(root, rel),
        crate::private::boundary_for(root, rel).is_some(),
    )?;
    // A backup's SQLite journal sits beside it while it is written; it is
    // scratch, never mail to index.
    entries.retain(|entry| !container::is_scratch_name(&entry.name));
    append_policy_markers(&dir, &mut entries);
    Ok(DirRead::Changed {
        mtime,
        entries,
        before,
        nested_files: false,
    })
}

/// Policy markers are hidden from file listings and name search, but the
/// catalog keeps their rows so adding or removing `.nomedia` / `.noindex`
/// is discovered as a folder change and reaches derived indexes.
fn append_policy_markers(dir: &std::path::Path, entries: &mut Vec<FileEntry>) {
    for name in [
        crate::photos::NO_MEDIA_MARKER,
        crate::photos::NO_INDEX_MARKER,
    ] {
        let path = dir.join(name);
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        entries.push(FileEntry {
            name: name.to_string(),
            kind: "file".to_string(),
            size: meta.len(),
            modified,
            hidden: true,
            saving: false,
            save_failed: false,
            original_name: None,
            original_path: None,
            link_target: None,
            caps: String::new(),
            private: false,
            in_private: false,
        });
    }
}

/// The write half of [`sync_dir`]. When the contents changed, subfolders
/// that vanished take their whole indexed subtree with them.
fn apply_dir_detailed(
    conn: &Connection,
    drive_id: &str,
    rel: &str,
    read: DirRead,
) -> anyhow::Result<IndexDelta> {
    match read {
        DirRead::Fresh(_) => Ok(IndexDelta::default()),
        DirRead::Gone => {
            if rel.is_empty() {
                return Ok(IndexDelta::default());
            }
            let mut removed = subtree_entry_paths(conn, drive_id, rel)?;
            removed.push(rel.to_string());
            forget_dir_tree(conn, drive_id, rel)?;
            Ok(IndexDelta {
                upserted: Vec::new(),
                removed,
            })
        }
        DirRead::Changed {
            mtime,
            entries,
            before,
            nested_files,
        } => {
            let (changed, gone) = replace_dir_detailed(conn, drive_id, rel, mtime, &entries)?;
            let mut removed: Vec<String> = gone.iter().map(|name| join_child(rel, name)).collect();
            // A real folder's subtrees belong to its subfolders only; inside
            // an email backup a message is a file that can own one too.
            let now: HashSet<&str> = entries
                .iter()
                .filter(|entry| nested_files || entry.kind == "dir")
                .map(|entry| entry.name.as_str())
                .collect();
            for gone in before.iter().filter(|n| !now.contains(&n.as_str())) {
                let child = join_child(rel, gone);
                removed.extend(subtree_entry_paths(conn, drive_id, &child)?);
                forget_dir_tree(conn, drive_id, &child)?;
            }
            Ok(IndexDelta {
                upserted: changed
                    .into_iter()
                    .map(|entry| (join_child(rel, &entry.name), entry))
                    .collect(),
                removed,
            })
        }
    }
}

/// Every indexed entry strictly under `rel` (not the folder's own entry in
/// its parent), as drive-relative paths. Read before forgetting a subtree so
/// derived indexes can drop exactly what went away.
fn subtree_entry_paths(
    conn: &Connection,
    drive_id: &str,
    rel: &str,
) -> anyhow::Result<Vec<String>> {
    let (from, to) = subtree_bounds(rel);
    let mut stmt = conn.prepare_cached(
        "SELECT parent, name FROM index_entries
         WHERE drive_id = ?1 AND (parent = ?2 OR (parent >= ?3 AND parent < ?4))",
    )?;
    let rows = stmt.query_map(params![drive_id, rel, from, to], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    Ok(rows
        .filter_map(Result::ok)
        .map(|(parent, name)| join_child(&parent, &name))
        .collect())
}

/// Index `start` and everything under it, shallowest folders first so the
/// top of a drive is searchable early. `tick` runs before each folder and
/// returns `false` to stop. Returns how many folders were visited.
pub fn scan_tree(
    conn: &Connection,
    drive_id: &str,
    root: &std::path::Path,
    start: &str,
    force: bool,
    tick: &mut dyn FnMut() -> bool,
) -> anyhow::Result<u64> {
    scan_tree_detailed(
        conn,
        drive_id,
        root,
        start,
        force,
        tick,
        &mut || true,
        &mut |_| {},
    )
    .map(|scan| scan.visited)
}

/// [`scan_tree`], also reporting in batches what changed and whether the
/// scan was complete. Derived indexes prune only after a complete scan.
/// `still_valid` is checked before each folder and before a batch commits.
#[allow(clippy::too_many_arguments)]
pub fn scan_tree_detailed(
    conn: &Connection,
    drive_id: &str,
    root: &std::path::Path,
    start: &str,
    force: bool,
    tick: &mut dyn FnMut() -> bool,
    still_valid: &mut dyn FnMut() -> bool,
    on_delta: &mut dyn FnMut(IndexDelta),
) -> anyhow::Result<TreeScan> {
    // Folders are read with no lock held, then their rows are written in one
    // short transaction per batch: the drive DB uses a rollback journal, so
    // each commit costs a journal create, fsync and unlink on USB, which
    // would dominate a first scan of thousands of folders. The batch is
    // bounded by rows as well as folders so the write lock is held briefly.
    const BATCH_DIRS: usize = 200;
    const BATCH_ROWS: usize = 20_000;
    const BATCH_TIME: std::time::Duration = std::time::Duration::from_millis(500);
    let mut pending: Vec<(String, DirRead)> = Vec::new();
    let mut rows = 0usize;
    let mut since = std::time::Instant::now();
    let mut queue = std::collections::VecDeque::from([start.to_string()]);
    let mut visited = 0u64;
    let mut complete = true;
    while let Some(rel) = queue.pop_front() {
        if !tick() || !still_valid() {
            complete = false;
            break;
        }
        match read_dir_state(conn, drive_id, root, &rel, force) {
            Ok(read) => {
                // Hidden folders stay unread: search never shows them, and
                // they're where tools keep huge caches.
                read.visit_children(|name| {
                    if !name.starts_with('.') {
                        queue.push_back(join_child(&rel, name));
                    }
                });
                let containers = read.container_files(conn, drive_id, &rel);
                let empty_before = pending.is_empty();
                if !matches!(read, DirRead::Fresh(_)) {
                    if empty_before {
                        since = std::time::Instant::now();
                    }
                    rows += read.weight();
                    pending.push((rel.clone(), read));
                }
                let virtual_rows =
                    sync_containers(conn, drive_id, root, &rel, &containers, &mut pending);
                if empty_before && virtual_rows > 0 {
                    since = std::time::Instant::now();
                }
                rows += virtual_rows;
            }
            // The drive going away is a failed scan; one unreadable folder
            // makes the result incomplete, never "everything was deleted".
            Err(e) if !root.is_dir() => return Err(e),
            Err(e) => {
                complete = false;
                tracing::debug!(drive_id, rel, error = %e, "search index skipped a folder");
            }
        }
        visited += 1;
        if !pending.is_empty()
            && (pending.len() >= BATCH_DIRS || rows >= BATCH_ROWS || since.elapsed() >= BATCH_TIME)
        {
            complete &= apply_batch_detailed(conn, drive_id, &mut pending, still_valid, on_delta);
            rows = 0;
        }
    }
    complete &= apply_batch_detailed(conn, drive_id, &mut pending, still_valid, on_delta);
    Ok(TreeScan { visited, complete })
}

/// Write a batch of folder reads in one transaction. A folder that fails to
/// write is skipped, as is a whole batch whose commit fails; either is read
/// again on a later scan because its freshness stamp was not stored. Returns
/// false when anything in the batch did not make it to disk.
fn apply_batch_detailed(
    conn: &Connection,
    drive_id: &str,
    pending: &mut Vec<(String, DirRead)>,
    still_valid: &mut dyn FnMut() -> bool,
    on_delta: &mut dyn FnMut(IndexDelta),
) -> bool {
    if pending.is_empty() {
        return true;
    }
    if !still_valid() {
        pending.clear();
        return false;
    }
    // Immediate: replace_dir reads rows before writing them, and a read lock
    // upgraded later fails at once if another connection is committing. If
    // the lock can't be had, each folder writes on its own.
    let batched = conn.is_autocommit() && conn.execute_batch("BEGIN IMMEDIATE").is_ok();
    if batched {
        let mut delta = IndexDelta::default();
        let mut ok = true;
        for (rel, read) in pending.drain(..) {
            match apply_dir_detailed(conn, drive_id, &rel, read) {
                Ok(d) => delta.extend(d),
                Err(e) => {
                    ok = false;
                    tracing::debug!(drive_id, rel, error = %e, "search index skipped a folder");
                }
            }
        }
        if !still_valid() {
            let _ = conn.execute_batch("ROLLBACK");
            return false;
        }
        if let Err(e) = conn.execute_batch("COMMIT") {
            let _ = conn.execute_batch("ROLLBACK");
            tracing::debug!(drive_id, error = %e, "search index batch was not saved");
            return false;
        }
        if !delta.is_empty() {
            on_delta(delta);
        }
        return ok;
    }
    if conn.is_autocommit() {
        // Could not take the write transaction now (another connection is
        // writing): fail the batch and let the catalog retry instead of
        // committing folders one by one without a mount check at commit.
        pending.clear();
        return false;
    }
    let mut ok = true;
    for (rel, read) in pending.drain(..) {
        if !still_valid() {
            return false;
        }
        match apply_dir_detailed(conn, drive_id, &rel, read) {
            Ok(delta) => {
                if !delta.is_empty() {
                    on_delta(delta);
                }
            }
            Err(e) => {
                ok = false;
                tracing::debug!(drive_id, rel, error = %e, "search index skipped a folder");
            }
        }
    }
    ok
}

/// Recursively re-read an adopted drive in full. The background indexer
/// (`search_indexer`) is the normal path; this is the blocking form.
pub fn scan_drive(
    _central: &Connection,
    drive_id: &str,
    root: &std::path::Path,
) -> anyhow::Result<u64> {
    let conn = crate::drives::drive_db::open(root)?;
    scan_tree(&conn, drive_id, root, "", true, &mut || true)
}

/// Like [`scan_drive`] without holding the central DB lock.
pub fn scan_drive_unlocked(
    _db: &crate::Db,
    drive_id: &str,
    root: &std::path::Path,
) -> anyhow::Result<u64> {
    let unused = Connection::open_in_memory()?;
    scan_drive(&unused, drive_id, root)
}

// ── Virtual entries of email backups ───────────────────────────────────────
//
// An email backup is one file, but its mail is listed like a folder tree so
// search and the indexers can read it. The rows below put that tree in the
// same index a real folder uses: parent `Fastmail.lunamailbak` holds `Inbox`,
// which holds `981`, which holds its attachments. Every virtual folder is
// stamped with the backup file's mtime, so a sync that wrote the file makes
// the next scan re-read it and an untouched one costs a few index reads.

/// Names of the backup files directly inside `rel`, from the index.
fn indexed_container_files(conn: &Connection, drive_id: &str, rel: &str) -> Vec<String> {
    let Ok(mut stmt) = conn.prepare_cached(
        "SELECT name FROM index_entries
          WHERE drive_id = ?1 AND parent = ?2 AND kind = 'file'
            AND name LIKE '%.lunamailbak'",
    ) else {
        return Vec::new();
    };
    stmt.query_map(params![drive_id, rel], |row| row.get::<_, String>(0))
        .map(|rows| {
            rows.filter_map(Result::ok)
                .filter(|name| container::is_mailbak_name(name))
                .collect()
        })
        .unwrap_or_default()
}

/// Drive-relative paths of the folders listed directly inside `rel`.
fn indexed_child_paths(conn: &Connection, drive_id: &str, rel: &str) -> Vec<String> {
    if rel.is_empty() {
        let Ok(mut stmt) = conn.prepare_cached("SELECT path FROM indexed_dirs WHERE drive_id = ?1")
        else {
            return Vec::new();
        };
        return stmt
            .query_map([drive_id], |row| row.get::<_, String>(0))
            .map(|rows| {
                rows.filter_map(Result::ok)
                    .filter(|path| !path.contains('/'))
                    .collect()
            })
            .unwrap_or_default();
    }
    let (from, to) = subtree_bounds(rel);
    let Ok(mut stmt) = conn.prepare_cached(
        "SELECT path FROM indexed_dirs
          WHERE drive_id = ?1 AND path >= ?2 AND path < ?3",
    ) else {
        return Vec::new();
    };
    let prefix = format!("{rel}/");
    stmt.query_map(params![drive_id, from, to], |row| row.get::<_, String>(0))
        .map(|rows| {
            rows.filter_map(Result::ok)
                .filter(|path| {
                    path.strip_prefix(&prefix)
                        .is_some_and(|rest| !rest.is_empty() && !rest.contains('/'))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Leaf names of the indexed folders directly inside `rel` — the shape
/// [`DirRead::Changed`] carries in `before`.
fn indexed_child_names(conn: &Connection, drive_id: &str, rel: &str) -> Vec<String> {
    indexed_child_paths(conn, drive_id, rel)
        .iter()
        .filter_map(|path| path.rsplit('/').next().map(str::to_string))
        .collect()
}

/// Indexed virtual roots (backup files) directly inside `rel`.
fn indexed_container_roots(conn: &Connection, drive_id: &str, rel: &str) -> Vec<String> {
    indexed_child_paths(conn, drive_id, rel)
        .into_iter()
        .filter(|path| {
            path.rsplit('/')
                .next()
                .is_some_and(container::is_mailbak_name)
        })
        .collect()
}

/// Add every email backup in `rel` to the pending batch and forget the trees
/// of backups that are gone. Returns the rough row count it queued.
fn sync_containers(
    conn: &Connection,
    drive_id: &str,
    root: &std::path::Path,
    rel: &str,
    present: &[String],
    pending: &mut Vec<(String, DirRead)>,
) -> usize {
    let mut rows = 0;
    for name in present {
        if name.starts_with('.') {
            continue;
        }
        rows += read_container(conn, drive_id, root, &join_child(rel, name), pending);
    }
    for stale in indexed_container_roots(conn, drive_id, rel) {
        let name = stale.rsplit('/').next().unwrap_or("");
        if !present.iter().any(|present| present.as_str() == name) {
            pending.push((stale, DirRead::Gone));
            rows += 1;
        }
    }
    rows
}

/// Read one backup's virtual tree into `pending`.
fn read_container(
    conn: &Connection,
    drive_id: &str,
    root: &std::path::Path,
    container_rel: &str,
    pending: &mut Vec<(String, DirRead)>,
) -> usize {
    let disk = root.join(crate::private::disk_rel(root, container_rel));
    let Ok(meta) = std::fs::metadata(&disk) else {
        pending.push((container_rel.to_string(), DirRead::Gone));
        return 1;
    };
    if !meta.is_file() {
        return 0;
    }
    let mtime = dir_stamp(&meta);
    let tree = match container::Container::open_in_drive(root, container_rel) {
        Ok(tree) => tree,
        Err(e) => {
            tracing::debug!(drive_id, path = container_rel, error = %e, "email backup was not read");
            return 0;
        }
    };
    let mut rows = 0;
    let mut queue = VecDeque::from([String::new()]);
    while let Some(inner) = queue.pop_front() {
        let rel = container::join(container_rel, &inner);
        let fresh = indexed_mtime(conn, drive_id, &rel) == Some(mtime);
        if fresh {
            // Written by this same version of the file: nothing below it
            // changed either, but a read cut short earlier may still have
            // left a folder unindexed, so walk the known children.
            for path in indexed_child_paths(conn, drive_id, &rel) {
                let child = path
                    .strip_prefix(container_rel)
                    .unwrap_or(path.as_str())
                    .trim_start_matches('/')
                    .to_string();
                queue.push_back(child);
            }
            continue;
        }
        let entries = match tree.list(&inner) {
            Ok(entries) => entries,
            Err(crate::mailbak::errors::MailbakError::OverBudget) => {
                tracing::debug!(
                    drive_id,
                    path = container_rel,
                    "email backup reached its read budget; the rest waits for a later pass"
                );
                break;
            }
            Err(e) => {
                tracing::debug!(drive_id, path = %rel, error = %e, "email backup folder was not read");
                continue;
            }
        };
        for entry in &entries {
            if entry.has_children() {
                queue.push_back(container::child(&inner, &entry.name));
            }
        }
        let before = indexed_child_names(conn, drive_id, &rel);
        let entries = entries
            .iter()
            .map(container::VirtualEntry::to_file_entry)
            .collect();
        let read = DirRead::Changed {
            mtime,
            entries,
            before,
            nested_files: true,
        };
        rows += read.weight();
        pending.push((rel, read));
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reindexing_keeps_private_folders_listed() {
        let dir = tempfile::tempdir().unwrap();
        let marker = luna_core::marker::Marker::new("d1", "D");
        let conn = crate::drives::drive_db::create(
            dir.path(),
            &marker,
            &luna_core::marker::pick_prefix(dir.path()).unwrap(),
        )
        .unwrap();
        std::fs::create_dir(dir.path().join("secret")).unwrap();
        crate::private::privatize(dir.path(), "secret", "u1").unwrap();
        std::fs::write(
            dir.path()
                .join(crate::private::disk_rel(dir.path(), "secret"))
                .join("note.txt"),
            "hi",
        )
        .unwrap();
        // Root and the private folder itself, as a write inside it triggers.
        for rel in ["", "secret"] {
            sync_dir(&conn, "d1", dir.path(), rel, true).unwrap();
        }
        let names = |parent: &str| -> Vec<String> {
            let stamp: i64 = conn
                .query_row(
                    "SELECT dir_mtime FROM indexed_dirs WHERE drive_id = 'd1' AND path = ?1",
                    [parent],
                    |r| r.get(0),
                )
                .unwrap();
            fresh_entries(&conn, "d1", parent, stamp)
                .unwrap()
                .into_iter()
                .map(|e| e.name)
                .collect()
        };
        assert!(names("").contains(&"secret".to_string()));
        assert!(names("secret").contains(&"note.txt".to_string()));
    }

    #[test]
    fn fresh_and_stale_index_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let marker = luna_core::marker::Marker::new("d1", "D");
        let conn = crate::drives::drive_db::create(
            dir.path(),
            &marker,
            &luna_core::marker::pick_prefix(dir.path()).unwrap(),
        )
        .unwrap();
        let entries = vec![
            FileEntry {
                name: "b".into(),
                kind: "file".into(),
                size: 1,
                modified: 1,
                hidden: false,
                saving: false,
                save_failed: false,
                original_name: None,
                original_path: None,
                link_target: None,
                caps: String::new(),
                private: false,
                in_private: false,
            },
            FileEntry {
                name: "a".into(),
                kind: "dir".into(),
                size: 0,
                modified: 1,
                hidden: false,
                saving: false,
                save_failed: false,
                original_name: None,
                original_path: None,
                link_target: None,
                caps: String::new(),
                private: false,
                in_private: false,
            },
        ];
        replace_dir(&conn, "d1", "sub", 42, &entries).unwrap();
        let got = fresh_entries(&conn, "d1", "sub", 42).unwrap();
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].name, "a");
        assert!(fresh_entries(&conn, "d1", "sub", 43).is_none());
    }

    #[test]
    fn folder_totals_indexed_sums_a_fresh_subtree() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        std::fs::write(root.join("a/one.txt"), b"12345").unwrap();
        std::fs::write(root.join("a/b/two.txt"), b"xy").unwrap();
        let marker = luna_core::marker::Marker::new("d1", "D");
        let conn = crate::drives::drive_db::create(
            &root,
            &marker,
            &luna_core::marker::pick_prefix(&root).unwrap(),
        )
        .unwrap();
        scan_drive(&conn, "d1", &root).unwrap();

        let mut all = |_: &str| true;
        let totals = folder_totals_indexed(&conn, &root, "d1", "a", &mut all).unwrap();
        assert_eq!(totals.bytes, 7);
        assert_eq!(totals.files, 2);
        assert_eq!(totals.dirs, 1);
        assert!(totals.complete);

        // The lens gates each directory's own entries, same as the walk.
        let mut only_b = |p: &str| p == "a/b";
        let scoped = folder_totals_indexed(&conn, &root, "d1", "a", &mut only_b).unwrap();
        assert_eq!(scoped.bytes, 2);
        assert_eq!(scoped.files, 1);
        assert_eq!(scoped.dirs, 0);
    }

    #[test]
    fn folder_totals_indexed_refuses_a_stale_or_missing_subtree() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        std::fs::create_dir_all(root.join("a")).unwrap();
        std::fs::write(root.join("a/one.txt"), b"1").unwrap();
        let marker = luna_core::marker::Marker::new("d1", "D");
        let conn = crate::drives::drive_db::create(
            &root,
            &marker,
            &luna_core::marker::pick_prefix(&root).unwrap(),
        )
        .unwrap();
        scan_drive(&conn, "d1", &root).unwrap();

        let mut all = |_: &str| true;
        // Never-indexed path -> None (caller walks instead).
        assert!(folder_totals_indexed(&conn, &root, "d1", "missing", &mut all).is_none());
        // A stale dir mtime anywhere in the subtree -> None.
        conn.execute(
            "UPDATE indexed_dirs SET dir_mtime = -1 WHERE path = 'a'",
            [],
        )
        .unwrap();
        assert!(folder_totals_indexed(&conn, &root, "d1", "", &mut all).is_none());
    }

    #[test]
    fn forget_dir_tree_drops_only_that_subtree() {
        let dir = tempfile::tempdir().unwrap();
        let marker = luna_core::marker::Marker::new("d1", "D");
        let conn = crate::drives::drive_db::create(
            dir.path(),
            &marker,
            &luna_core::marker::pick_prefix(dir.path()).unwrap(),
        )
        .unwrap();
        // The folder, its subtree, and look-alikes that must survive: a
        // sibling sharing the prefix, a differently-cased one, `%`/`_` names.
        for path in ["a", "a/deep", "ab", "a0", "A", "a_b", "50%", "50%/x"] {
            replace_dir(&conn, "d1", path, 1, &[]).unwrap();
        }
        replace_dir(&conn, "d2", "a", 1, &[]).unwrap();

        forget_dir_tree(&conn, "d1", "a").unwrap();
        let left: Vec<String> = conn
            .prepare("SELECT path FROM indexed_dirs WHERE drive_id = 'd1' ORDER BY path")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(left, ["50%", "50%/x", "A", "a0", "a_b", "ab"]);
        // Another drive is untouched.
        assert!(fresh_entries(&conn, "d2", "a", 1).is_some());

        forget_dir_tree(&conn, "d1", "50%").unwrap();
        let left: i64 = conn
            .query_row(
                "SELECT count(*) FROM indexed_dirs WHERE drive_id = 'd1' AND path LIKE '50%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(left, 0);
    }

    fn file(name: &str, size: u64, modified: i64) -> FileEntry {
        FileEntry {
            name: name.into(),
            kind: "file".into(),
            size,
            modified,
            hidden: false,
            saving: false,
            save_failed: false,
            original_name: None,
            original_path: None,
            link_target: None,
            caps: String::new(),
            private: false,
            in_private: false,
        }
    }

    #[test]
    fn replace_dir_writes_only_what_changed() {
        let dir = tempfile::tempdir().unwrap();
        let marker = luna_core::marker::Marker::new("d1", "D");
        let conn = crate::drives::drive_db::create(
            dir.path(),
            &marker,
            &luna_core::marker::pick_prefix(dir.path()).unwrap(),
        )
        .unwrap();
        let rowid = |name: &str| -> Option<i64> {
            conn.query_row(
                "SELECT rowid FROM index_entries WHERE drive_id = 'd1' AND parent = 'p' AND name = ?1",
                [name],
                |r| r.get(0),
            )
            .ok()
        };
        let fts = |q: &str| -> i64 {
            conn.query_row(
                "SELECT count(*) FROM index_fts WHERE index_fts MATCH ?1",
                [q],
                |r| r.get(0),
            )
            .unwrap()
        };
        replace_dir(
            &conn,
            "d1",
            "p",
            1,
            &[
                file("same.txt", 1, 1),
                file("grows.txt", 1, 1),
                file("gone.txt", 1, 1),
            ],
        )
        .unwrap();
        let same = rowid("same.txt").unwrap();
        let grows = rowid("grows.txt").unwrap();
        let changes_before = conn.total_changes();

        replace_dir(
            &conn,
            "d1",
            "p",
            2,
            &[
                file("same.txt", 1, 1),
                file("grows.txt", 9, 2),
                file("renamed.txt", 1, 1),
            ],
        )
        .unwrap();
        assert_eq!(rowid("same.txt"), Some(same));
        assert_eq!(rowid("grows.txt"), Some(grows));
        assert!(rowid("gone.txt").is_none());
        let size: i64 = conn
            .query_row(
                "SELECT size FROM index_entries WHERE rowid = ?1",
                [grows],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(size, 9);
        assert!(fresh_entries(&conn, "d1", "p", 2).is_some());
        assert_eq!(fts("renamed"), 1);
        assert_eq!(fts("gone"), 0);
        assert_eq!(fts("same"), 1);

        // A repeat of the same listing writes no entry rows at all; only the
        // folder's own freshness stamp changes.
        let changes = conn.total_changes();
        assert!(changes > changes_before);
        replace_dir(
            &conn,
            "d1",
            "p",
            3,
            &[
                file("same.txt", 1, 1),
                file("grows.txt", 9, 2),
                file("renamed.txt", 1, 1),
            ],
        )
        .unwrap();
        assert_eq!(conn.total_changes() - changes, 1);
        assert!(conn.is_autocommit());
    }

    #[test]
    fn replace_dir_nests_inside_a_batch_and_rolls_back_alone() {
        let dir = tempfile::tempdir().unwrap();
        let marker = luna_core::marker::Marker::new("d1", "D");
        let conn = crate::drives::drive_db::create(
            dir.path(),
            &marker,
            &luna_core::marker::pick_prefix(dir.path()).unwrap(),
        )
        .unwrap();
        conn.execute_batch("BEGIN IMMEDIATE").unwrap();
        replace_dir(&conn, "d1", "a", 1, &[file("x.txt", 1, 1)]).unwrap();
        assert!(!conn.is_autocommit());
        conn.execute_batch("COMMIT").unwrap();
        assert!(fresh_entries(&conn, "d1", "a", 1).is_some());
    }

    #[test]
    fn scan_tree_indexes_more_folders_than_one_batch() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        for i in 0..250 {
            std::fs::create_dir_all(root.join(format!("f{i}"))).unwrap();
            std::fs::write(root.join(format!("f{i}/n{i}.txt")), b"x").unwrap();
        }
        let marker = luna_core::marker::Marker::new("d1", "D");
        let conn = crate::drives::drive_db::create(
            &root,
            &marker,
            &luna_core::marker::pick_prefix(&root).unwrap(),
        )
        .unwrap();
        let visited = scan_tree(&conn, "d1", &root, "", true, &mut || true).unwrap();
        assert_eq!(visited, 251);
        assert!(conn.is_autocommit());
        let files: i64 = conn
            .query_row(
                "SELECT count(*) FROM index_entries
                 WHERE drive_id = 'd1' AND parent != '' AND kind = 'file'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(files, 250);
    }

    /// Write a one-message backup with one PDF attachment.
    fn write_backup(path: &std::path::Path) {
        use crate::mailbak::mime;
        use crate::mailbak::store::{NewAttachment, NewEvent, NewMessage, Store};

        let raw = concat!(
            "From: Maria Chen <maria@chenbuilds.example>\r\n",
            "To: Sam <sam@example.com>\r\n",
            "Subject: Kitchen quote\r\n",
            "Date: Thu, 27 Nov 2025 09:30:00 +0000\r\n",
            "Message-ID: <quote-1@chenbuilds.example>\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/mixed; boundary=\"q\"\r\n",
            "\r\n",
            "--q\r\n",
            "Content-Type: text/plain; charset=utf-8\r\n",
            "\r\n",
            "See the quote.\r\n",
            "--q\r\n",
            "Content-Type: application/pdf\r\n",
            "Content-Disposition: attachment; filename=\"quote-v2.pdf\"\r\n",
            "Content-Transfer-Encoding: base64\r\n",
            "\r\n",
            "JVBERi0xLjQK\r\n",
            "--q--\r\n",
        );
        let parsed = mime::parse(raw.as_bytes());
        let mut store = Store::open(path).unwrap();
        let folder = store.upsert_folder("Inbox", "inbox", 1).unwrap();
        let message = NewMessage {
            folder_id: folder,
            uid: 1,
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
                .map(|attachment| NewAttachment {
                    part_path: attachment.part_path,
                    name: attachment.name,
                    mime: attachment.mime,
                    size: attachment.size,
                    blake3: attachment.blake3,
                    inline: attachment.inline,
                })
                .collect(),
            events: Vec::<NewEvent>::new(),
        };
        store.insert_message(&message).unwrap();
    }

    #[test]
    fn email_backups_index_their_mail_as_virtual_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        std::fs::create_dir_all(&root).unwrap();
        let marker = luna_core::marker::Marker::new("d1", "D");
        let conn = crate::drives::drive_db::create(
            &root,
            &marker,
            &luna_core::marker::pick_prefix(&root).unwrap(),
        )
        .unwrap();
        write_backup(&root.join("Fastmail.lunamailbak"));
        // A journal sidecar is scratch; it must never look like a user file.
        // It is empty: SQLite treats an empty journal as nothing to recover,
        // while a journal with junk in it counts as a crashed write, which a
        // read-only reader cannot repair and so refuses to open the backup.
        std::fs::write(root.join("Fastmail.lunamailbak-journal"), b"").unwrap();

        scan_drive(&conn, "d1", &root).unwrap();
        let names = |parent: &str| -> Vec<String> {
            let mut stmt = conn
                .prepare(
                    "SELECT name FROM index_entries
                      WHERE drive_id = 'd1' AND parent = ?1 ORDER BY name",
                )
                .unwrap();
            stmt.query_map([parent], |row| row.get::<_, String>(0))
                .unwrap()
                .map(Result::unwrap)
                .collect()
        };
        assert_eq!(names(""), ["Fastmail.lunamailbak"]);
        assert_eq!(names("Fastmail.lunamailbak"), ["Inbox"]);
        assert_eq!(names("Fastmail.lunamailbak/Inbox"), ["1"]);
        assert_eq!(
            names("Fastmail.lunamailbak/Inbox/1"),
            ["quote-v2.pdf"],
            "the attachment is a virtual file under its message"
        );
        // Search can find the message and the attachment by name.
        let found: i64 = conn
            .query_row(
                "SELECT count(*) FROM index_fts
                  JOIN index_entries e ON e.rowid = index_fts.rowid
                 WHERE index_fts MATCH 'quote' AND e.parent = 'Fastmail.lunamailbak/Inbox/1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(found, 1);

        // A second scan keeps the tree and stays quiet about it.
        scan_drive(&conn, "d1", &root).unwrap();
        assert_eq!(names("Fastmail.lunamailbak/Inbox"), ["1"]);

        // Removing the backup forgets its whole virtual tree on the next scan.
        std::fs::remove_file(root.join("Fastmail.lunamailbak")).unwrap();
        scan_drive(&conn, "d1", &root).unwrap();
        assert!(names("Fastmail.lunamailbak").is_empty());
        assert!(names("Fastmail.lunamailbak/Inbox").is_empty());
    }
}

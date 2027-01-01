//! Per-drive SQLite microdb: the `.luna-<uuid>.sqlite3` file at each drive root.
//!
//! Holds drive identity plus drive-scoped metadata that must not wear the OS
//! eMMC: file index, scrub hashes, photos, trash paths, upload sessions,
//! per-user recents, and forwarding addresses for moved files.
//! While a connection is held or pooled the database uses WAL with a bounded
//! auto-checkpoint, so commits do not create, fsync and unlink a rollback
//! journal on the drive for every write. When a connection is evicted or a
//! drive is ejected the WAL is checkpointed and the journal mode returns to
//! DELETE, so at rest the drive carries only the single `.sqlite3` marker and
//! no `-wal`/`-shm`/`-journal` sidecars.
//!
//! The marker file name carries the drive's unique `.luna-<uuid>` prefix —
//! every other Luna-owned name on the drive (trash, thumbs, protected copies,
//! upload temps) shares it. `open` locates the marker by name shape, so the
//! prefix never needs to be threaded through callers.
//!
//! Central `luna.db` still owns users, access members/links, albums,
//! protection *rules*, jobs, and the thin drives registry.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use luna_core::marker::{self, Marker};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};

/// The drive's marker/microdb path: first `.luna-<uuid>.sqlite3` at `root`.
pub fn find_db_file(root: &Path) -> Option<PathBuf> {
    marker::first_marker(root).map(|(_, path)| path)
}

/// The drive's `.luna-<uuid>` prefix, if it carries a marker.
pub fn prefix_for(root: &Path) -> Option<String> {
    marker::first_marker(root).map(|(prefix, _)| prefix)
}

/// The drive has no marker file at all — nothing was opened, nothing failed
/// to read. Only this case may be rebuilt; a file that exists but is corrupt
/// or unreadable is a real error and must stay one.
#[derive(Debug)]
pub struct NoMarker;

impl std::fmt::Display for NoMarker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("drive has no .luna-<uuid>.sqlite3 marker")
    }
}

impl std::error::Error for NoMarker {}

/// True when `err` is only the absence of the marker file.
pub fn is_no_marker(err: &anyhow::Error) -> bool {
    err.downcast_ref::<NoMarker>().is_some()
}

/// Open the drive's marker microdb and apply the full drive schema.
///
/// Fails when the drive has no marker — a foreign drive must never gain
/// Luna files as a side effect of opening.
pub fn open(root: &Path) -> anyhow::Result<DriveConn> {
    let path = find_db_file(root).ok_or_else(|| anyhow::Error::new(NoMarker))?;
    open_file(&path)
}

/// Check that `root` still holds the marker belonging to `expected`.
/// A different drive mounted at the same path must never be indexed or
/// pruned as the old one. Opens read-only, so checking a foreign or dead
/// mount cannot create files or migrate its database.
pub fn verify_id(root: &Path, expected: &str) -> anyhow::Result<()> {
    let path = find_db_file(root).ok_or_else(|| anyhow::Error::new(NoMarker))?;
    let conn = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let id: Option<String> = conn
        .query_row("SELECT id FROM identity LIMIT 1", [], |r| r.get(0))
        .optional()?;
    match id {
        Some(id) if id == expected => Ok(()),
        Some(_) => anyhow::bail!("the drive marker belongs to a different drive"),
        None => anyhow::bail!("the drive marker has no identity"),
    }
}

/// A drive microdb connection that goes back to the per-drive pool when
/// dropped. Derefs to `rusqlite::Connection`, so callers use it like one.
#[derive(Debug)]
pub struct DriveConn {
    conn: Option<Connection>,
    key: Option<Key>,
    epoch: u64,
}

impl std::ops::Deref for DriveConn {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        self.conn
            .as_ref()
            .expect("connection is present until drop")
    }
}

impl std::ops::DerefMut for DriveConn {
    fn deref_mut(&mut self) -> &mut Connection {
        self.conn
            .as_mut()
            .expect("connection is present until drop")
    }
}

impl Drop for DriveConn {
    fn drop(&mut self) {
        let (Some(conn), Some(key)) = (self.conn.take(), self.key.take()) else {
            return;
        };
        let conn = conn;
        // Never return a connection left inside a transaction.
        let in_transaction = !conn.is_autocommit();
        if in_transaction {
            let _ = conn.execute_batch("ROLLBACK");
        }
        if in_transaction || !conn.is_autocommit() {
            retire(conn);
            return;
        }
        // A replaced or removed file must not get this stale connection back.
        if file_key(&key.0).as_ref() != Some(&key) {
            retire(conn);
            return;
        }
        let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
        let state = guard.get_or_insert_with(State::default);
        let epoch = state.epochs.get(&key.0).copied().unwrap_or(0);
        if epoch != self.epoch {
            drop(guard);
            retire(conn);
            return;
        }
        let key_idle = state.idle.get(&key).map_or(0, Vec::len);
        let total: usize = state.idle.values().map(Vec::len).sum();
        if key_idle >= MAX_IDLE_PER_KEY || total >= MAX_IDLE_TOTAL {
            drop(guard);
            retire(conn);
            return;
        }
        state
            .idle
            .entry(key)
            .or_default()
            .push((conn, Instant::now()));
        ensure_reaper(state);
    }
}

type Key = (PathBuf, u64, u64);

struct State {
    idle: HashMap<Key, Vec<(Connection, Instant)>>,
    epochs: HashMap<PathBuf, u64>,
    reaper: bool,
}

impl Default for State {
    fn default() -> Self {
        Self {
            idle: HashMap::new(),
            epochs: HashMap::new(),
            reaper: false,
        }
    }
}

/// Idle connections kept open per drive database.
const MAX_IDLE_PER_KEY: usize = 2;
/// Total idle connections kept across all drives (x 2 MiB page cache each).
const MAX_IDLE_TOTAL: usize = 16;
/// How long an idle connection stays open before the reaper closes it and
/// checkpoints the WAL back to a single DELETE-mode file.
const IDLE_KEEP: Duration = Duration::from_secs(120);

static STATE: Mutex<Option<State>> = Mutex::new(None);

/// The database file and its identity: a reformatted or swapped drive at the
/// same mount point is another file. Falls back to path + mtime where dev/ino
/// is unavailable.
fn file_key(path: &Path) -> Option<Key> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = std::fs::metadata(path).ok()?;
        Some((path.to_path_buf(), meta.dev(), meta.ino()))
    }
    #[cfg(not(unix))]
    {
        let meta = std::fs::metadata(path).ok()?;
        let mtime = meta
            .modified()
            .ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_nanos() as u64;
        Some((path.to_path_buf(), 0, mtime))
    }
}

fn ensure_reaper(state: &mut State) {
    if state.reaper {
        return;
    }
    state.reaper = true;
    let spawned = std::thread::Builder::new()
        .name("drive-db-pool".into())
        .spawn(reap);
    if spawned.is_err() {
        state.reaper = false;
    }
}

/// Close idle connections once they pass [`IDLE_KEEP`]; ends when none are
/// left.
fn reap() {
    let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        let Some(state) = guard.as_mut() else {
            return;
        };
        let now = Instant::now();
        let mut closing = Vec::new();
        let mut next: Option<Instant> = None;
        for list in state.idle.values_mut() {
            let mut i = 0;
            while i < list.len() {
                let due = list[i].1 + IDLE_KEEP;
                if due <= now {
                    closing.push(list.swap_remove(i).0);
                } else {
                    next = Some(next.map_or(due, |n| n.min(due)));
                    i += 1;
                }
            }
        }
        state.idle.retain(|_, list| !list.is_empty());
        let Some(next) = next else {
            state.reaper = false;
            drop(guard);
            for conn in closing {
                retire(conn);
            }
            return;
        };
        drop(guard);
        for conn in closing {
            retire(conn);
        }
        std::thread::sleep(next.saturating_duration_since(Instant::now()));
        guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
    }
}

/// Checkpoint the WAL and switch back to DELETE so the drive at rest carries
/// only the single `.sqlite3` marker file.
fn clean_close(conn: &Connection) {
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    let _ = conn.pragma_update(None, "journal_mode", "DELETE");
}

/// Close a connection that will not go back into the pool.
fn retire(conn: Connection) {
    if conn.is_autocommit() {
        clean_close(&conn);
    }
}

/// Close and evict every idle pooled connection for the drive at `root`, and
/// stop checked-out connections from returning to the pool when dropped.
/// Call before unmounting, removing or reformatting a drive.
pub fn close_drive(root: &Path) {
    let mut closing = Vec::new();
    {
        let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
        let Some(state) = guard.as_mut() else {
            return;
        };
        let mut affected: std::collections::HashSet<PathBuf> = state
            .idle
            .keys()
            .filter(|k| k.0.parent() == Some(root))
            .map(|k| k.0.clone())
            .collect();
        affected.extend(
            state
                .epochs
                .keys()
                .filter(|p| p.parent() == Some(root))
                .cloned(),
        );
        if let Some(path) = find_db_file(root) {
            affected.insert(path);
        }
        for path in &affected {
            let epoch = state.epochs.entry(path.clone()).or_insert(0);
            *epoch = epoch.wrapping_add(1);
        }
        state.idle.retain(|k, list| {
            if affected.contains(&k.0) {
                closing.append(list);
                false
            } else {
                true
            }
        });
    }
    for (conn, _) in closing {
        retire(conn);
    }
}

fn open_file(path: &Path) -> anyhow::Result<DriveConn> {
    let key = file_key(path)
        .ok_or_else(|| anyhow::anyhow!("drive database is missing: {}", path.display()))?;
    let mut stale = Vec::new();
    let mut found = None;
    let epoch;
    {
        let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
        let state = guard.get_or_insert_with(State::default);
        // Connections to a file that was replaced at the same path go now.
        state.idle.retain(|k, list| {
            if k.0 == key.0 && (k.1, k.2) != (key.1, key.2) {
                stale.append(list);
                false
            } else {
                true
            }
        });
        epoch = state.epochs.get(&key.0).copied().unwrap_or(0);
        if let Some(list) = state.idle.get_mut(&key) {
            if let Some((conn, _)) = list.pop() {
                found = Some(conn);
            }
            if list.is_empty() {
                state.idle.remove(&key);
            }
        }
        if found.is_some() {
            // Keep the reaper running if other connections remain idle.
            ensure_reaper(state);
        }
    }
    for (conn, _) in stale {
        retire(conn);
    }
    if let Some(conn) = found {
        return Ok(DriveConn {
            conn: Some(conn),
            key: Some(key),
            epoch,
        });
    }
    let conn = Connection::open(path)?;
    configure(&conn)?;
    // Request paths open the microdb many times a second (listings, search,
    // upload chunks); the ~60-statement migration and the photo-place COUNT
    // only need to run once per file per process. The stamp lives in the
    // file itself, so a different drive at the same mount point, a reformat
    // or a rebuilt marker always carries some other value and is migrated.
    let stamp = migrated_stamp();
    let current: i64 = conn
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .unwrap_or(0);
    if current != stamp {
        migrate_schema(&conn)?;
        // A read-only drive can't take the stamp; it just migrates on each open.
        let _ = conn.pragma_update(None, "user_version", stamp);
    }
    Ok(DriveConn {
        conn: Some(conn),
        key: Some(key),
        epoch,
    })
}

/// A random non-zero value fixed for this process: written to a microdb's
/// `user_version` once its schema is current, so a new lunad binary (a new
/// process) always re-runs the migration.
fn migrated_stamp() -> i64 {
    static STAMP: std::sync::OnceLock<i64> = std::sync::OnceLock::new();
    *STAMP.get_or_init(|| {
        // user_version is a signed 32-bit header field.
        let v = uuid::Uuid::new_v4().as_u128() as u32 as i32;
        i64::from(if v == 0 { 1 } else { v })
    })
}

/// The `.luna-<uuid>` prefix this drive already uses, read from the Luna-owned
/// names still on it (`{p}-trash`, `{p}-thumbs`, `{p}-backups`, private items,
/// upload temps).
///
/// The marker file is the only thing that records the prefix, so when that
/// file is gone this is how a rebuilt microdb lands back beside the drive's
/// existing trash instead of somewhere the trash is not.
pub fn prefix_in_use(root: &Path) -> Option<String> {
    let entries = std::fs::read_dir(root).ok()?;
    let mut counts: std::collections::BTreeMap<String, usize> = std::collections::BTreeMap::new();
    let mut trash: Vec<String> = Vec::new();
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let Some(prefix) = marker::extract_prefix(&name) else {
            continue;
        };
        *counts.entry(prefix.clone()).or_default() += 1;
        if name == format!("{prefix}-trash") {
            trash.push(prefix);
        }
    }
    // The trash dir is the one that must be found again: it holds the
    // person's deleted files, and nothing else can point at it. Otherwise the
    // prefix with the most leftovers wins (ties by name, so two calls on the
    // same drive always choose the same one).
    trash.sort();
    trash.into_iter().next().or_else(|| {
        counts
            .into_iter()
            .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(&a.0)))
            .map(|(prefix, _)| prefix)
    })
}

/// Serializes marker creation, so two requests that both find the microdb
/// gone cannot write two different markers and split the drive's trash
/// between them.
fn rebuild_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

/// Rebuild the marker microdb for a drive Luna already knows, reusing the
/// `.luna-<uuid>` prefix its trash, thumbnails and backups still carry.
///
/// Only for a drive whose marker file is gone — callers check
/// [`is_no_marker`] first, so a corrupt microdb is never replaced. A second
/// caller that raced the first finds the marker already there and claims it
/// in place (see [`create`]), which changes nothing.
pub fn rebuild(root: &Path, marker: &Marker) -> anyhow::Result<DriveConn> {
    let _guard = rebuild_lock().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(path) = find_db_file(root) {
        return open_file(&path);
    }
    let prefix = match prefix_in_use(root) {
        Some(prefix) => prefix,
        None => marker::pick_prefix(root)?,
    };
    create(root, marker, &prefix)
}

/// Create or claim the `{prefix}.sqlite3` microdb with identity, then apply
/// the full schema.
///
/// If the marker file already exists as a SQLite microdb, identity is
/// updated in place and other tables (index, photos, hashes, uploads,
/// trash) are preserved. When the drive id changes, `drive_id` columns are
/// rewritten to match.
pub fn create(root: &Path, marker: &Marker, prefix: &str) -> anyhow::Result<DriveConn> {
    let path = root.join(marker::marker_file_name(prefix));
    if path.is_file() {
        // Claim identity in place so index/photos/hash/upload tables survive.
        let conn = open_file(&path)?;
        if let Some(old) = read_identity(&conn)?
            && old.id != marker.id
        {
            rewrite_drive_ids(&conn, &old.id, &marker.id)?;
        }
        upsert_identity(&conn, marker)?;
        return Ok(conn);
    }
    marker::write_marker(root, marker, prefix)
        .map_err(|e| anyhow::anyhow!("could not create drive database: {e}"))?;
    open_file(&path)
}

fn upsert_identity(conn: &Connection, marker: &Marker) -> anyhow::Result<()> {
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM identity", [])?;
    tx.execute(
        "INSERT INTO identity (id, label, format_version) VALUES (?1, ?2, ?3)",
        params![marker.id, marker.label, marker.v as i64],
    )?;
    tx.commit()?;
    Ok(())
}

fn rewrite_drive_ids(conn: &Connection, old_id: &str, new_id: &str) -> anyhow::Result<()> {
    for sql in [
        "UPDATE index_entries SET drive_id = ?1 WHERE drive_id = ?2",
        "UPDATE indexed_dirs SET drive_id = ?1 WHERE drive_id = ?2",
        "UPDATE file_hashes SET drive_id = ?1 WHERE drive_id = ?2",
        "UPDATE uploads SET drive_id = ?1 WHERE drive_id = ?2",
    ] {
        conn.execute(sql, params![new_id, old_id])?;
    }
    Ok(())
}

/// Copy drive-scoped rows left in central `luna.db` (pre-microdb) into the
/// drive's marker file.
///
/// Safe to call repeatedly: uses `INSERT OR IGNORE`, then deletes the migrated
/// central rows for this drive. When every legacy table is empty, drops them.
pub fn migrate_from_central(
    central: &Connection,
    drive_id: &str,
    dest: &Connection,
) -> anyhow::Result<()> {
    if !central_has_legacy_drive_tables(central) {
        return Ok(());
    }

    if table_exists(central, "index_entries") {
        let mut stmt = central.prepare(
            "SELECT drive_id, parent, name, kind, size, modified, hidden
             FROM index_entries WHERE drive_id = ?1",
        )?;
        let rows = stmt.query_map(params![drive_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, i64>(5)?,
                row.get::<_, i64>(6)?,
            ))
        })?;
        {
            let mut insert = dest.prepare(
                "INSERT OR IGNORE INTO index_entries
                 (drive_id, parent, name, kind, size, modified, hidden)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )?;
            for row in rows.flatten() {
                let (d, parent, name, kind, size, modified, hidden) = row;
                insert.execute(params![d, parent, name, kind, size, modified, hidden])?;
            }
        }
        let _ = central.execute(
            "DELETE FROM index_entries WHERE drive_id = ?1",
            params![drive_id],
        );
    }

    if table_exists(central, "indexed_dirs") {
        let mut stmt = central.prepare(
            "SELECT drive_id, path, dir_mtime, indexed_at FROM indexed_dirs WHERE drive_id = ?1",
        )?;
        let rows = stmt.query_map(params![drive_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })?;
        {
            let mut insert = dest.prepare(
                "INSERT OR IGNORE INTO indexed_dirs (drive_id, path, dir_mtime, indexed_at)
                 VALUES (?1, ?2, ?3, ?4)",
            )?;
            for row in rows.flatten() {
                let (d, path, dir_mtime, indexed_at) = row;
                insert.execute(params![d, path, dir_mtime, indexed_at])?;
            }
        }
        let _ = central.execute(
            "DELETE FROM indexed_dirs WHERE drive_id = ?1",
            params![drive_id],
        );
    }

    if table_exists(central, "file_hashes") {
        let mut stmt = central.prepare(
            "SELECT drive_id, path, size, mtime, hash, verified_at
             FROM file_hashes WHERE drive_id = ?1",
        )?;
        let rows = stmt.query_map(params![drive_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, i64>(5)?,
            ))
        })?;
        {
            let mut insert = dest.prepare(
                "INSERT OR IGNORE INTO file_hashes
                 (drive_id, path, size, mtime, hash, verified_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )?;
            for row in rows.flatten() {
                let (d, path, size, mtime, hash, verified_at) = row;
                insert.execute(params![d, path, size, mtime, hash, verified_at])?;
            }
        }
        let _ = central.execute(
            "DELETE FROM file_hashes WHERE drive_id = ?1",
            params![drive_id],
        );
    }

    if table_exists(central, "uploads") {
        let mut stmt = central.prepare(
            "SELECT id, drive_id, path, name, size, received, state, error, created_at, updated_at
             FROM uploads WHERE drive_id = ?1",
        )?;
        let rows = stmt.query_map(params![drive_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, i64>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, String>(7).unwrap_or_default(),
                row.get::<_, i64>(8)?,
                row.get::<_, i64>(9)?,
            ))
        })?;
        let mut upload_ids = Vec::new();
        {
            let mut insert = dest.prepare(
                "INSERT OR IGNORE INTO uploads
                 (id, drive_id, path, name, size, received, state, error, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            )?;
            for row in rows.flatten() {
                let (id, d, path, name, size, received, state, error, created_at, updated_at) = row;
                insert.execute(params![
                    id, d, path, name, size, received, state, error, created_at, updated_at
                ])?;
                upload_ids.push(id);
            }
        }
        if table_exists(central, "upload_chunks") {
            let mut insert_chunk = dest.prepare(
                "INSERT OR IGNORE INTO upload_chunks (upload_id, start, end) VALUES (?1, ?2, ?3)",
            )?;
            for upload_id in &upload_ids {
                let mut chunk_stmt = central.prepare(
                    "SELECT upload_id, start, end FROM upload_chunks WHERE upload_id = ?1",
                )?;
                let chunks = chunk_stmt.query_map(params![upload_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                })?;
                for chunk in chunks.flatten() {
                    let (uid, start, end) = chunk;
                    insert_chunk.execute(params![uid, start, end])?;
                }
                let _ = central.execute(
                    "DELETE FROM upload_chunks WHERE upload_id = ?1",
                    params![upload_id],
                );
            }
        }
        let _ = central.execute("DELETE FROM uploads WHERE drive_id = ?1", params![drive_id]);
    }

    drop_legacy_drive_tables_if_empty(central);
    Ok(())
}

fn central_has_legacy_drive_tables(central: &Connection) -> bool {
    ["index_entries", "indexed_dirs", "file_hashes", "uploads"]
        .iter()
        .any(|t| table_exists(central, t))
}

fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
        params![name],
        |_| Ok(()),
    )
    .is_ok()
}

fn drop_legacy_drive_tables_if_empty(central: &Connection) {
    for table in [
        "index_entries",
        "indexed_dirs",
        "file_hashes",
        "upload_chunks",
        "uploads",
    ] {
        if !table_exists(central, table) {
            continue;
        }
        let count: i64 = central
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap_or(1);
        if count == 0 {
            let _ = central.execute_batch(&format!("DROP TABLE IF EXISTS {table};"));
        }
    }
}

/// Open a drive microdb and pull any leftover central rows for this drive.
pub fn open_migrating(
    root: &Path,
    central: &Connection,
    drive_id: &str,
) -> anyhow::Result<DriveConn> {
    let conn = open(root)?;
    migrate_from_central(central, drive_id, &conn)?;
    Ok(conn)
}

fn configure(conn: &Connection) -> anyhow::Result<()> {
    conn.busy_timeout(Duration::from_secs(5))?;
    // While a connection is open the microdb runs in WAL so each write does
    // not create, fsync and unlink a rollback journal on the drive. Closing
    // an evicted connection checkpoints and switches back to DELETE, so the
    // drive at rest stays a single file. A read-only filesystem cannot switch;
    // it keeps DELETE and stays readable.
    match conn.pragma_update(None, "journal_mode", "WAL") {
        Ok(()) => {
            let _ = conn.pragma_update(None, "wal_autocheckpoint", 1000i64);
        }
        Err(err) => {
            tracing::debug!(%err, "drive database kept DELETE journal mode");
        }
    }
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    conn.pragma_update(None, "cache_size", -2048i64)?; // 2 MiB per drive
    Ok(())
}

/// Name search: an external-content FTS5 table over file and folder names, kept in
/// step by triggers. The trigram tokenizer makes every 3-letter piece of a
/// name findable, so substring and typo-tolerant searches are index lookups
/// instead of a scan of every row. Writers must change rows with an upsert
/// (never `INSERT OR REPLACE`, which skips delete triggers).
fn ensure_search_fts(conn: &Connection) -> anyhow::Result<()> {
    let existed = table_exists(conn, "index_fts");
    conn.execute_batch(
        "CREATE VIRTUAL TABLE IF NOT EXISTS index_fts USING fts5(
            name,
            content = 'index_entries', content_rowid = 'rowid',
            tokenize = 'trigram remove_diacritics 1'
         );
         CREATE TRIGGER IF NOT EXISTS index_fts_ai AFTER INSERT ON index_entries BEGIN
            INSERT INTO index_fts(rowid, name) VALUES (new.rowid, new.name);
         END;
         CREATE TRIGGER IF NOT EXISTS index_fts_ad AFTER DELETE ON index_entries BEGIN
            INSERT INTO index_fts(index_fts, rowid, name)
            VALUES ('delete', old.rowid, old.name);
         END;
         CREATE TRIGGER IF NOT EXISTS index_fts_au AFTER UPDATE ON index_entries BEGIN
            INSERT INTO index_fts(index_fts, rowid, name)
            VALUES ('delete', old.rowid, old.name);
            INSERT INTO index_fts(rowid, name) VALUES (new.rowid, new.name);
         END;",
    )?;
    if !existed {
        // Rows indexed before the table existed.
        conn.execute("INSERT INTO index_fts(index_fts) VALUES ('rebuild')", [])?;
    }
    Ok(())
}

/// True when `column` is part of `table`'s primary key. Used to spot a table
/// whose key shape predates the current schema.
fn table_primary_key_is(conn: &Connection, table: &str, column: &str) -> anyhow::Result<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(1)?;
        let pk: i64 = row.get(5)?;
        if name == column {
            return Ok(pk > 0);
        }
    }
    Ok(false)
}

fn ensure_column(conn: &Connection, table: &str, column: &str, decl: &str) -> anyhow::Result<()> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let cols = stmt.query_map([], |row| row.get::<_, String>(1))?;
    let mut found = false;
    for col in cols {
        if col? == column {
            found = true;
            break;
        }
    }
    if !found {
        conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {decl}"))?;
    }
    Ok(())
}

pub fn migrate_schema(conn: &Connection) -> anyhow::Result<()> {
    // No backcompat: the mailbaks table used to be keyed by file id, which let
    // a byte copy share the original's row and credential. Drop the old shape
    // and let the scan rebuild the rows by path.
    if table_exists(conn, "mailbaks") && !table_primary_key_is(conn, "mailbaks", "rel_path")? {
        conn.execute("DROP TABLE mailbaks", [])?;
    }
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS identity (
            id TEXT PRIMARY KEY NOT NULL,
            label TEXT NOT NULL,
            format_version INTEGER NOT NULL DEFAULT 1
         );
         CREATE TABLE IF NOT EXISTS index_entries (
            drive_id TEXT NOT NULL,
            parent TEXT NOT NULL,
            name TEXT NOT NULL,
            kind TEXT NOT NULL,
            size INTEGER NOT NULL,
            modified INTEGER NOT NULL,
            hidden INTEGER NOT NULL,
            PRIMARY KEY (drive_id, parent, name)
         );
         CREATE TABLE IF NOT EXISTS indexed_dirs (
            drive_id TEXT NOT NULL,
            path TEXT NOT NULL,
            dir_mtime INTEGER NOT NULL,
            indexed_at INTEGER NOT NULL,
            PRIMARY KEY (drive_id, path)
         );
         CREATE INDEX IF NOT EXISTS index_entries_name
            ON index_entries(name COLLATE NOCASE);
         CREATE TABLE IF NOT EXISTS file_hashes (
            drive_id TEXT NOT NULL,
            path TEXT NOT NULL,
            size INTEGER NOT NULL,
            mtime INTEGER NOT NULL,
            hash TEXT NOT NULL,
            verified_at INTEGER NOT NULL,
            PRIMARY KEY (drive_id, path)
         );
         CREATE TABLE IF NOT EXISTS photos (
            path TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            size INTEGER NOT NULL,
            mtime INTEGER NOT NULL,
            taken_at INTEGER NOT NULL DEFAULT 0,
            kind TEXT NOT NULL DEFAULT 'image',
            width INTEGER NOT NULL DEFAULT 0,
            height INTEGER NOT NULL DEFAULT 0,
            lat REAL,
            lon REAL,
            place_label TEXT NOT NULL DEFAULT '',
            place_city TEXT NOT NULL DEFAULT '',
            place_region TEXT NOT NULL DEFAULT '',
            place_country TEXT NOT NULL DEFAULT '',
            camera_make TEXT NOT NULL DEFAULT '',
            camera_model TEXT NOT NULL DEFAULT '',
            lens TEXT NOT NULL DEFAULT '',
            iso INTEGER NOT NULL DEFAULT 0,
            focal_mm REAL NOT NULL DEFAULT 0,
            flash INTEGER NOT NULL DEFAULT -1,
            has_thumb INTEGER NOT NULL DEFAULT 0,
            duration_secs INTEGER NOT NULL DEFAULT 0
         );
         CREATE INDEX IF NOT EXISTS photos_place
            ON photos(lat, lon);
         CREATE TABLE IF NOT EXISTS favorites (
            user_id TEXT NOT NULL,
            path TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (user_id, path)
         );
         -- Photo cleanup and the timeline's album filter look rows up by
         -- path alone; the primary key leads with user_id.
         CREATE INDEX IF NOT EXISTS favorites_path ON favorites(path);
         -- Per-user recent items. The drive is implicit from this database;
         -- drive_id is still stored so the row shape matches the API.
         CREATE TABLE IF NOT EXISTS user_recents (
            user_id TEXT NOT NULL,
            drive_id TEXT NOT NULL,
            path TEXT NOT NULL,
            kind TEXT NOT NULL,
            accessed_at INTEGER NOT NULL,
            PRIMARY KEY (user_id, path)
         );
         CREATE INDEX IF NOT EXISTS idx_user_recents_user_accessed
            ON user_recents (user_id, accessed_at DESC);
         CREATE INDEX IF NOT EXISTS idx_user_recents_drive_path
            ON user_recents (drive_id, path);
         -- Forwarding addresses for moved/renamed files on this drive. The
         -- old drive is implicit from this database.
         CREATE TABLE IF NOT EXISTS path_moves (
            old_path TEXT PRIMARY KEY,
            new_drive TEXT NOT NULL,
            new_path TEXT NOT NULL,
            moved_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS path_moves_moved_at ON path_moves(moved_at);
         CREATE TABLE IF NOT EXISTS trash_meta (
            entry_name TEXT PRIMARY KEY NOT NULL,
            original_path TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS private_items (
            id TEXT PRIMARY KEY NOT NULL,
            name TEXT NOT NULL,
            owner_user_id TEXT NOT NULL,
            path TEXT NOT NULL
         );
         CREATE UNIQUE INDEX IF NOT EXISTS private_items_path ON private_items(path);
         CREATE TABLE IF NOT EXISTS uploads (
            id TEXT PRIMARY KEY,
            drive_id TEXT NOT NULL,
            path TEXT NOT NULL,
            name TEXT NOT NULL,
            size INTEGER NOT NULL,
            received INTEGER NOT NULL DEFAULT 0,
            state TEXT NOT NULL,
            error TEXT NOT NULL DEFAULT '',
            principal TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS upload_chunks (
            upload_id TEXT NOT NULL,
            start INTEGER NOT NULL,
            end INTEGER NOT NULL,
            PRIMARY KEY (upload_id, start)
         );
         -- Email backups (`.lunamailbak`) on this drive. The row only holds
         -- what the scheduler needs to decide a sync is due without opening
         -- the file; the account and folders stay inside the backup itself.
         CREATE TABLE IF NOT EXISTS mailbaks (
            rel_path TEXT COLLATE NOCASE PRIMARY KEY,
            file_id TEXT NOT NULL,
            created_by TEXT NOT NULL,
            schedule TEXT NOT NULL DEFAULT '1h',
            paused INTEGER NOT NULL DEFAULT 0,
            last_result TEXT,
            last_error TEXT
         );
         CREATE INDEX IF NOT EXISTS mailbaks_file
            ON mailbaks(file_id);
         -- Office document versions. Each row is one saved snapshot; the
         -- content is kept in the drive's {prefix}-versions store as
         -- deduplicated ZIP members (or a compressed whole file for RTF).
         CREATE TABLE IF NOT EXISTS office_versions (
            path TEXT NOT NULL,
            version INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            author_id TEXT NOT NULL,
            author_name TEXT NOT NULL,
            file_type TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            manifest TEXT NOT NULL,
            size INTEGER NOT NULL,
            PRIMARY KEY (path, version)
         );
         CREATE INDEX IF NOT EXISTS office_versions_path
            ON office_versions(path);
         -- People in photos: detector results, anonymous/named local
         -- groups and per-person rejections stay on the drive, so vectors
         -- travel inside its encryption and never reach luna.db.
         CREATE TABLE IF NOT EXISTS face_scans (
            path TEXT PRIMARY KEY,
            size INTEGER NOT NULL,
            mtime INTEGER NOT NULL,
            version INTEGER NOT NULL,
            count INTEGER,
            error TEXT NOT NULL DEFAULT '',
            attempts INTEGER NOT NULL DEFAULT 0,
            retry_at INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS faces (
            path TEXT NOT NULL,
            face_uid TEXT NOT NULL,
            idx INTEGER NOT NULL,
            size INTEGER NOT NULL,
            mtime INTEGER NOT NULL,
            version INTEGER NOT NULL,
            x1 REAL NOT NULL,
            y1 REAL NOT NULL,
            x2 REAL NOT NULL,
            y2 REAL NOT NULL,
            score REAL NOT NULL,
            embedding BLOB NOT NULL,
            embedding_scale REAL NOT NULL DEFAULT 1.0,
            group_id TEXT,
            PRIMARY KEY (path, face_uid)
         );
         CREATE INDEX IF NOT EXISTS faces_group ON faces(group_id);
         CREATE TABLE IF NOT EXISTS face_groups (
            id TEXT PRIMARY KEY,
            pinned INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            cover_path TEXT NOT NULL DEFAULT '',
            cover_uid TEXT NOT NULL DEFAULT ''
         );
         CREATE TABLE IF NOT EXISTS face_rejections (
            person_id TEXT NOT NULL,
            path TEXT NOT NULL,
            face_uid TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (person_id, path, face_uid)
         );",
    )?;
    ensure_search_fts(conn)?;
    crate::files::content::store::ensure_schema(conn)?;
    // Legacy album sharing tables — replaced by access_members/access_links
    // in the central DB. `archive` held per-user archived photos; the Photos
    // archive feature is gone.
    let _ = conn.execute_batch(
        "DROP TABLE IF EXISTS album_members;
         DROP TABLE IF EXISTS album_invites;
         DROP TABLE IF EXISTS archive;
         DROP TABLE IF EXISTS albums;
         DROP TABLE IF EXISTS album_items;",
    );
    // Additive columns for existing drive DBs (CREATE TABLE IF NOT EXISTS
    // does not alter already-created tables).
    ensure_column(
        conn,
        "photos",
        "duration_secs",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    ensure_column(conn, "photos", "camera_make", "TEXT NOT NULL DEFAULT ''")?;
    ensure_column(conn, "photos", "camera_model", "TEXT NOT NULL DEFAULT ''")?;
    ensure_column(conn, "photos", "lens", "TEXT NOT NULL DEFAULT ''")?;
    ensure_column(conn, "photos", "iso", "INTEGER NOT NULL DEFAULT 0")?;
    ensure_column(conn, "photos", "focal_mm", "REAL NOT NULL DEFAULT 0")?;
    ensure_column(conn, "photos", "flash", "INTEGER NOT NULL DEFAULT -1")?;
    ensure_column(conn, "photos", "place_city", "TEXT NOT NULL DEFAULT ''")?;
    ensure_column(conn, "photos", "place_region", "TEXT NOT NULL DEFAULT ''")?;
    ensure_column(conn, "photos", "place_country", "TEXT NOT NULL DEFAULT ''")?;
    // Rows that predate `principal` keep the empty default — they can only
    // be driven by an admin, never silently adopted by another session.
    ensure_column(conn, "uploads", "principal", "TEXT NOT NULL DEFAULT ''")?;
    // Trash provenance: the private folder an item sat in when it was
    // deleted. Recorded at trash time so a later move or removal of that
    // folder can never expose the entry.
    ensure_column(
        conn,
        "trash_meta",
        "private_owner",
        "TEXT NOT NULL DEFAULT ''",
    )?;
    ensure_column(
        conn,
        "trash_meta",
        "private_path",
        "TEXT NOT NULL DEFAULT ''",
    )?;
    backfill_photo_places(conn)?;
    // Timeline ordering uses mtime only when the capture date is unknown.
    // The plain (taken_at, mtime, path) index cannot supply that order.
    // Keep the slower query available where an index cannot be written.
    if let Err(err) = conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS photos_effective_timeline
            ON photos(COALESCE(NULLIF(taken_at, 0), mtime) DESC, path);
         DROP INDEX IF EXISTS photos_timeline;",
    ) {
        tracing::debug!(%err, "could not update the photo timeline index");
    }
    Ok(())
}

/// Fill derived place columns for GPS'd rows indexed before they existed.
/// Idempotent — a row with any place column filled is left alone, so this
/// becomes a no-op once caught up. Rows that enrich to all-empty (e.g. open
/// ocean) are re-checked on each open, which is a handful of rows at most.
fn backfill_photo_places(conn: &Connection) -> anyhow::Result<()> {
    let pending: bool = conn.query_row(
        "SELECT EXISTS (
            SELECT 1 FROM photos
            WHERE lat IS NOT NULL AND lon IS NOT NULL
              AND place_city = '' AND place_region = '' AND place_country = ''
         )",
        [],
        |r| r.get(0),
    )?;
    if !pending {
        return Ok(());
    }
    let places = crate::photos::places::index();
    let rows = {
        let mut sel = conn.prepare(
            "SELECT path, lat, lon FROM photos
             WHERE lat IS NOT NULL AND lon IS NOT NULL
               AND place_city = '' AND place_region = '' AND place_country = ''",
        )?;
        sel.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, f64>(1)?,
                r.get::<_, f64>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?
    };
    let tx = conn.unchecked_transaction()?;
    {
        let mut upd = tx.prepare(
            "UPDATE photos
             SET place_city = ?2, place_region = ?3, place_country = ?4, place_label = ?5
             WHERE path = ?1",
        )?;
        for (path, lat, lon) in rows {
            let info = places.enrich(lat, lon);
            upd.execute(params![
                path,
                info.city,
                info.region,
                info.country,
                info.label
            ])?;
        }
    }
    tx.commit()?;
    Ok(())
}

pub fn read_identity(conn: &Connection) -> anyhow::Result<Option<Marker>> {
    let row = conn
        .query_row(
            "SELECT id, label, format_version FROM identity LIMIT 1",
            [],
            |r| {
                Ok(Marker {
                    v: r.get::<_, i64>(2)? as u32,
                    id: r.get(0)?,
                    label: r.get(1)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

pub fn set_label(conn: &Connection, label: &str) -> anyhow::Result<()> {
    conn.execute("UPDATE identity SET label = ?1", params![label])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn create_open_round_trip_identity_and_no_wal_sidecars() {
        let dir = tempdir().unwrap();
        let marker = Marker::new("drive-1", "Photos");
        let prefix = marker::pick_prefix(dir.path()).unwrap();
        create(dir.path(), &marker, &prefix).unwrap();
        let conn = open(dir.path()).unwrap();
        let id = read_identity(&conn).unwrap().unwrap();
        assert_eq!(id.id, "drive-1");
        assert_eq!(id.label, "Photos");
        drop(conn);
        close_drive(dir.path());
        let db_file = find_db_file(dir.path()).unwrap();
        assert_eq!(db_file, dir.path().join(format!("{prefix}.sqlite3")));
        assert!(!dir.path().join(format!("{prefix}.sqlite3-wal")).exists());
        assert!(!dir.path().join(format!("{prefix}.sqlite3-shm")).exists());
        assert!(
            !dir.path()
                .join(format!("{prefix}.sqlite3-journal"))
                .exists()
        );
        assert_eq!(prefix_for(dir.path()).as_deref(), Some(prefix.as_str()));
    }

    #[test]
    fn the_schema_carries_the_email_backup_registry() {
        let dir = tempdir().unwrap();
        let marker = Marker::new("drive-1", "Mail");
        let prefix = marker::pick_prefix(dir.path()).unwrap();
        let conn = create(dir.path(), &marker, &prefix).unwrap();
        assert!(table_exists(&conn, "mailbaks"));
        let columns: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(mailbaks)").unwrap();
            stmt.query_map([], |row| row.get(1))
                .unwrap()
                .map(Result::unwrap)
                .collect()
        };
        assert_eq!(
            columns,
            vec![
                "rel_path",
                "file_id",
                "created_by",
                "schedule",
                "paused",
                "last_result",
                "last_error"
            ]
        );
        assert!(table_primary_key_is(&conn, "mailbaks", "rel_path").unwrap());
    }

    #[test]
    fn open_migrates_once_but_always_migrates_a_replaced_file() {
        let dir = tempdir().unwrap();
        let marker = Marker::new("drive-1", "Photos");
        let prefix = marker::pick_prefix(dir.path()).unwrap();
        create(dir.path(), &marker, &prefix).unwrap();
        let conn = open(dir.path()).unwrap();
        let stamp: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(stamp, migrated_stamp());
        // A stamped file is trusted: a dropped table stays dropped.
        conn.execute_batch("DROP TABLE trash_meta").unwrap();
        drop(conn);
        let conn = open(dir.path()).unwrap();
        assert!(!table_exists(&conn, "trash_meta"));
        drop(conn);

        // The same marker path replaced by a fresh file (a reformat, another
        // drive at this mount point) carries no stamp and gets the schema.
        let path = find_db_file(dir.path()).unwrap();
        std::fs::remove_file(&path).unwrap();
        marker::write_marker(dir.path(), &marker, &prefix).unwrap();
        let conn = open(dir.path()).unwrap();
        assert!(table_exists(&conn, "trash_meta"));
        assert!(table_exists(&conn, "photos"));
    }

    #[test]
    fn open_refuses_a_drive_with_no_marker() {
        let dir = tempdir().unwrap();
        let err = open(dir.path()).unwrap_err();
        assert!(is_no_marker(&err), "{err}");
        // And it must not have created any Luna files.
        assert!(marker::find_markers(dir.path()).is_empty());
    }

    #[test]
    fn rebuild_reuses_the_prefix_its_trash_still_carries() {
        let dir = tempdir().unwrap();
        let marker = Marker::new("drive-1", "Photos");
        let prefix = marker::pick_prefix(dir.path()).unwrap();
        create(dir.path(), &marker, &prefix).unwrap();
        // Something the person deleted before the microdb went missing.
        let trash = dir.path().join(format!("{prefix}-trash"));
        std::fs::create_dir(&trash).unwrap();
        std::fs::write(trash.join("1710000000-photo.jpg"), b"jpeg").unwrap();
        // The marker file is what went missing — the trash stays.
        std::fs::remove_file(dir.path().join(marker::marker_file_name(&prefix))).unwrap();
        assert!(is_no_marker(&open(dir.path()).unwrap_err()));

        let conn = rebuild(dir.path(), &marker).unwrap();
        // Same prefix, so the trash dir is the same dir — not a new one.
        assert_eq!(prefix_for(dir.path()).as_deref(), Some(prefix.as_str()));
        assert_eq!(
            find_db_file(dir.path()).unwrap(),
            dir.path().join(format!("{prefix}.sqlite3"))
        );
        let id = read_identity(&conn).unwrap().unwrap();
        assert_eq!(id.id, "drive-1", "the drive keeps its own id");
        assert_eq!(id.label, "Photos");
        // The rebuilt microdb is a working one: the full schema is there and
        // the old trash entry is still on disk beside it.
        let meta: i64 = conn
            .query_row("SELECT COUNT(*) FROM trash_meta", [], |r| r.get(0))
            .unwrap();
        assert_eq!(meta, 0);
        assert!(trash.join("1710000000-photo.jpg").is_file());
        drop(conn);
        close_drive(dir.path());
        assert!(!dir.path().join(format!("{prefix}.sqlite3-wal")).exists());
        assert!(!dir.path().join(format!("{prefix}.sqlite3-shm")).exists());
    }

    #[test]
    fn rebuild_leaves_a_corrupt_microdb_alone() {
        let dir = tempdir().unwrap();
        let marker = Marker::new("drive-1", "Photos");
        let prefix = marker::pick_prefix(dir.path()).unwrap();
        let path = dir.path().join(marker::marker_file_name(&prefix));
        std::fs::write(&path, b"this is not a database").unwrap();

        // A file that exists but cannot be read is a real error, never the
        // "no marker" case that may be rebuilt.
        let err = open(dir.path()).unwrap_err();
        assert!(!is_no_marker(&err), "{err}");
        // And rebuild refuses it too, rather than replacing the file.
        assert!(rebuild(dir.path(), &marker).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"this is not a database");
    }

    #[test]
    fn rebuild_with_nothing_left_over_picks_a_fresh_prefix() {
        let dir = tempdir().unwrap();
        let marker = Marker::new("drive-1", "Photos");
        let conn = rebuild(dir.path(), &marker).unwrap();
        assert_eq!(read_identity(&conn).unwrap().unwrap().id, "drive-1");
        assert!(prefix_for(dir.path()).is_some());
    }

    #[test]
    fn create_preserves_existing_microdb_tables() {
        let dir = tempdir().unwrap();
        let first = Marker::new("old-id", "Old");
        let prefix = marker::pick_prefix(dir.path()).unwrap();
        let conn = create(dir.path(), &first, &prefix).unwrap();
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, taken_at, kind)
             VALUES ('a.jpg', 'a.jpg', 10, 1, 1, 'image')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO index_entries (drive_id, parent, name, kind, size, modified, hidden)
             VALUES ('old-id', '', 'a.jpg', 'file', 10, 1, 0)",
            [],
        )
        .unwrap();
        drop(conn);

        let second = Marker::new("new-id", "New Label");
        let conn = create(dir.path(), &second, &prefix).unwrap();
        let id = read_identity(&conn).unwrap().unwrap();
        assert_eq!(id.id, "new-id");
        assert_eq!(id.label, "New Label");
        let photos: i64 = conn
            .query_row("SELECT COUNT(*) FROM photos", [], |r| r.get(0))
            .unwrap();
        assert_eq!(photos, 1, "photos rows must survive re-claim");
        let indexed: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM index_entries WHERE drive_id = 'new-id'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(indexed, 1, "drive_id columns must be rewritten");
        let leftover: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM index_entries WHERE drive_id = 'old-id'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(leftover, 0);
    }

    #[test]
    fn migrates_central_index_hashes_and_uploads() {
        let dir = tempdir().unwrap();
        let central_path = dir.path().join("luna.db");
        let central = Connection::open(&central_path).unwrap();
        central
            .execute_batch(
                "CREATE TABLE index_entries (
                    drive_id TEXT NOT NULL, parent TEXT NOT NULL, name TEXT NOT NULL,
                    kind TEXT NOT NULL, size INTEGER NOT NULL, modified INTEGER NOT NULL,
                    hidden INTEGER NOT NULL, PRIMARY KEY (drive_id, parent, name));
                 CREATE TABLE indexed_dirs (
                    drive_id TEXT NOT NULL, path TEXT NOT NULL, dir_mtime INTEGER NOT NULL,
                    indexed_at INTEGER NOT NULL, PRIMARY KEY (drive_id, path));
                 CREATE TABLE file_hashes (
                    drive_id TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL,
                    mtime INTEGER NOT NULL, hash TEXT NOT NULL, verified_at INTEGER NOT NULL,
                    PRIMARY KEY (drive_id, path));
                 CREATE TABLE uploads (
                    id TEXT PRIMARY KEY, drive_id TEXT NOT NULL, path TEXT NOT NULL,
                    name TEXT NOT NULL, size INTEGER NOT NULL, received INTEGER NOT NULL,
                    state TEXT NOT NULL, error TEXT NOT NULL DEFAULT '',
                    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
                 CREATE TABLE upload_chunks (
                    upload_id TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
                    PRIMARY KEY (upload_id, start));",
            )
            .unwrap();
        central
            .execute(
                "INSERT INTO index_entries VALUES ('d1', '', 'x.txt', 'file', 3, 1, 0)",
                [],
            )
            .unwrap();
        central
            .execute("INSERT INTO indexed_dirs VALUES ('d1', '', 1, 2)", [])
            .unwrap();
        central
            .execute(
                "INSERT INTO file_hashes VALUES ('d1', 'x.txt', 3, 1, 'abc', 2)",
                [],
            )
            .unwrap();
        central
            .execute(
                "INSERT INTO uploads VALUES ('u1', 'd1', '', 'x.txt', 3, 1, 'active', '', 1, 1)",
                [],
            )
            .unwrap();
        central
            .execute("INSERT INTO upload_chunks VALUES ('u1', 0, 1)", [])
            .unwrap();
        // Other drive stays until its own migrate.
        central
            .execute(
                "INSERT INTO index_entries VALUES ('d2', '', 'y.txt', 'file', 1, 1, 0)",
                [],
            )
            .unwrap();

        let root = dir.path().join("drive");
        std::fs::create_dir_all(&root).unwrap();
        let prefix = marker::pick_prefix(&root).unwrap();
        let dest = create(&root, &Marker::new("d1", "D"), &prefix).unwrap();
        migrate_from_central(&central, "d1", &dest).unwrap();

        let n: i64 = dest
            .query_row(
                "SELECT COUNT(*) FROM index_entries WHERE drive_id = 'd1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 1);
        let hash: String = dest
            .query_row(
                "SELECT hash FROM file_hashes WHERE path = 'x.txt'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hash, "abc");
        let upload: String = dest
            .query_row("SELECT id FROM uploads WHERE id = 'u1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(upload, "u1");
        let chunk: i64 = dest
            .query_row(
                "SELECT end FROM upload_chunks WHERE upload_id = 'u1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(chunk, 1);

        let left: i64 = central
            .query_row(
                "SELECT COUNT(*) FROM index_entries WHERE drive_id = 'd1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(left, 0);
        let other: i64 = central
            .query_row(
                "SELECT COUNT(*) FROM index_entries WHERE drive_id = 'd2'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(other, 1);
        assert!(
            table_exists(&central, "index_entries"),
            "legacy tables remain until every drive is migrated"
        );
    }
    #[test]
    fn pooled_connection_reuses_and_clean_close_leaves_single_file() {
        let dir = tempdir().unwrap();
        let marker = Marker::new("drive-pool", "Pool");
        let prefix = marker::pick_prefix(dir.path()).unwrap();
        {
            let conn = create(dir.path(), &marker, &prefix).unwrap();
            conn.execute_batch("CREATE TEMP TABLE pool_mark (x); CREATE TABLE kept (v TEXT); INSERT INTO kept VALUES ('ok');")
                .unwrap();
            assert_eq!(
                conn.pragma_query_value(None, "journal_mode", |r| r.get::<_, String>(0))
                    .unwrap(),
                "wal"
            );
        }
        // Dropping returns the connection to the pool; another checkout reuses it.
        let again = open(dir.path()).unwrap();
        let marked: i64 = again
            .query_row(
                "SELECT COUNT(*) FROM temp.sqlite_master WHERE name = 'pool_mark'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(marked, 1, "the pooled connection is reused");
        let kept: String = again
            .query_row("SELECT v FROM kept", [], |r| r.get(0))
            .unwrap();
        assert_eq!(kept, "ok");
        drop(again);
        // An eviction checkpoints and switches back to DELETE: no sidecars.
        close_drive(dir.path());
        let base = dir.path().join(format!("{prefix}.sqlite3"));
        assert!(base.is_file());
        assert!(!dir.path().join(format!("{prefix}.sqlite3-wal")).exists());
        assert!(!dir.path().join(format!("{prefix}.sqlite3-shm")).exists());
        // Reopening reads the committed row from the single file.
        let reopened = open(dir.path()).unwrap();
        let kept: String = reopened
            .query_row("SELECT v FROM kept", [], |r| r.get(0))
            .unwrap();
        assert_eq!(kept, "ok");
    }

    #[test]
    fn a_connection_left_in_a_transaction_is_not_reused() {
        let dir = tempdir().unwrap();
        let marker = Marker::new("drive-txn", "Txn");
        let prefix = marker::pick_prefix(dir.path()).unwrap();
        {
            let conn = create(dir.path(), &marker, &prefix).unwrap();
            conn.execute_batch("CREATE TEMP TABLE txn_mark (x); BEGIN IMMEDIATE;")
                .unwrap();
        }
        let fresh = open(dir.path()).unwrap();
        let marked: i64 = fresh
            .query_row(
                "SELECT COUNT(*) FROM temp.sqlite_master WHERE name = 'txn_mark'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            marked, 0,
            "a connection dropped inside a transaction is discarded"
        );
        drop(fresh);
        close_drive(dir.path());
    }

    #[test]
    fn open_recovers_orphaned_wal_sidecars() {
        let src = tempdir().unwrap();
        let marker = Marker::new("drive-wal", "WAL");
        let prefix = marker::pick_prefix(src.path()).unwrap();
        let conn = create(src.path(), &marker, &prefix).unwrap();
        drop(conn);
        close_drive(src.path());
        let db_name = format!("{prefix}.sqlite3");
        let src_db = src.path().join(&db_name);
        // A live writer in WAL mode leaves sidecars that need recovery.
        let writer = Connection::open(&src_db).unwrap();
        writer.pragma_update(None, "journal_mode", "WAL").unwrap();
        writer
            .execute_batch("CREATE TABLE recovered (v TEXT); INSERT INTO recovered VALUES ('yes');")
            .unwrap();
        let dst = tempdir().unwrap();
        for suffix in ["", "-wal", "-shm"] {
            let from = src.path().join(format!("{db_name}{suffix}"));
            if from.exists() {
                std::fs::copy(&from, dst.path().join(format!("{db_name}{suffix}"))).unwrap();
            }
        }
        drop(writer);
        assert!(dst.path().join(format!("{db_name}-wal")).exists());
        // Opening read-write recovers the WAL and the committed row.
        let recovered = open(dst.path()).unwrap();
        let value: String = recovered
            .query_row("SELECT v FROM recovered", [], |r| r.get(0))
            .unwrap();
        assert_eq!(value, "yes");
        drop(recovered);
        close_drive(dst.path());
        assert!(!dst.path().join(format!("{db_name}-wal")).exists());
        assert!(!dst.path().join(format!("{db_name}-shm")).exists());
    }
}

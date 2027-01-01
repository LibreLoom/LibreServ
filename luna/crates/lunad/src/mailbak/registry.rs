//! The per-drive register of `.lunamailbak` files.
//!
//! An email backup is an ordinary file, so its row lives in the drive's own
//! microdb (`drives/drive_db.rs`), not in the central `luna.db`: plug the
//! drive into another Luna and its backups come with it. The table holds just
//! enough for the scheduler to find a due file without opening it; the account
//! address, folders and schedule itself stay inside the backup file.
//!
//! The hooks mirror `backup/drive_backup/ops.rs`:
//!
//! - [`register`] adds or repaths a row when a file is opened.
//! - [`on_moved`] follows a file or a folder it sits in, on the same drive or
//!   onto another one. It never fails: the move already happened.
//! - [`delete`] drops a row and the account password saved for it, so a
//!   deleted backup never leaves a credential behind. [`forget`] does that for
//!   every backup at or under a path that left Files.
//! - [`rebuild_from_scan`] rebuilds the table from the files on a drive after
//!   the microdb was lost, and drops rows whose file is really gone.

use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension, params};

use crate::access::{normalize_subject_path, path_contains};
use crate::drives::drive_db;
use crate::drives::layout::Layout;

/// The one extension an email backup wears.
pub const EXTENSION: &str = "lunamailbak";

/// Schedules a backup may carry, the same strings the file's meta stores.
pub const SCHEDULES: [&str; 5] = ["15m", "1h", "6h", "1d", "manual"];

/// One row of the drive's `mailbaks` table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub file_id: String,
    /// Drive-relative path, no leading slash.
    pub rel_path: String,
    /// The Luna account that made the backup. Syncs run as this person.
    pub created_by: String,
    /// `15m`, `1h`, `6h`, `1d` or `manual`.
    pub schedule: String,
    pub paused: bool,
    /// What the last sync did: `ok`, `error`, `paused` or `reconnect`.
    pub last_result: Option<String>,
    /// Plain-language reason the last sync failed, when it did.
    pub last_error: Option<String>,
}

/// Every registered backup on the drive, by path.
pub fn list(conn: &Connection) -> anyhow::Result<Vec<Entry>> {
    let mut stmt = conn.prepare(
        "SELECT file_id, rel_path, created_by, schedule, paused, last_result, last_error
         FROM mailbaks ORDER BY rel_path COLLATE NOCASE",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(Entry {
            file_id: row.get(0)?,
            rel_path: row.get(1)?,
            created_by: row.get(2)?,
            schedule: row.get(3)?,
            paused: row.get::<_, i64>(4)? != 0,
            last_result: row.get(5)?,
            last_error: row.get(6)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// One row, when the drive knows this path.
pub fn get(conn: &Connection, rel_path: &str) -> anyhow::Result<Option<Entry>> {
    let wanted = normalize_subject_path(rel_path);
    Ok(list(conn)?
        .into_iter()
        .find(|entry| normalize_subject_path(&entry.rel_path) == wanted))
}

/// Add a backup, or update the row at the same path.
///
/// The path is the key, not the file id: a byte copy at another path is a
/// separate row with no credential, so it opens to Reconnect instead of
/// taking over the original. Reopening the same file keeps its creator,
/// schedule and paused state; a different file at the same path replaces the
/// row and starts without the old credential.
pub fn register(
    conn: &Connection,
    file_id: &str,
    rel_path: &str,
    created_by: &str,
) -> anyhow::Result<()> {
    let result = register_inner(conn, file_id, rel_path, created_by);
    if result.is_ok() {
        crate::mailbak::scheduler::nudge();
    }
    result
}

fn register_inner(
    conn: &Connection,
    file_id: &str,
    rel_path: &str,
    created_by: &str,
) -> anyhow::Result<()> {
    let file_id = file_id.trim();
    if file_id.is_empty() {
        anyhow::bail!("an email backup needs a file id");
    }
    let rel_path = clean_rel(rel_path).ok_or_else(|| anyhow::anyhow!("invalid backup path"))?;
    conn.execute(
        "INSERT INTO mailbaks (file_id, rel_path, created_by) VALUES (?1, ?2, ?3)
         ON CONFLICT(rel_path) DO UPDATE SET
             created_by = CASE
                 WHEN mailbaks.file_id = excluded.file_id THEN mailbaks.created_by
                 ELSE excluded.created_by
             END,
             file_id = excluded.file_id",
        params![file_id, rel_path, created_by],
    )?;
    Ok(())
}

/// The schedule the file should sync on. The file's own meta stays the
/// source of truth; the scheduler reads this copy so it does not have to open
/// every backup every minute.
pub fn set_schedule(conn: &Connection, rel_path: &str, schedule: &str) -> anyhow::Result<()> {
    let rel_path = clean_rel(rel_path).ok_or_else(|| anyhow::anyhow!("invalid backup path"))?;
    conn.execute(
        "UPDATE mailbaks SET schedule = ?2 WHERE rel_path = ?1",
        params![rel_path, schedule],
    )?;
    Ok(())
}

/// Pause or resume a backup without changing anything else.
pub fn set_paused(conn: &Connection, rel_path: &str, paused: bool) -> anyhow::Result<()> {
    let rel_path = clean_rel(rel_path).ok_or_else(|| anyhow::anyhow!("invalid backup path"))?;
    let paused = if paused { 1i64 } else { 0i64 };
    conn.execute(
        "UPDATE mailbaks SET paused = ?2 WHERE rel_path = ?1",
        params![rel_path, paused],
    )?;
    Ok(())
}

/// Record how a sync ended. `result` is one of `ok`, `error`, `paused` or
/// `reconnect`, and `error` carries the plain-language reason when it failed.
pub fn record_result(
    conn: &Connection,
    rel_path: &str,
    result: &str,
    error: Option<&str>,
) -> anyhow::Result<()> {
    let rel_path = clean_rel(rel_path).ok_or_else(|| anyhow::anyhow!("invalid backup path"))?;
    conn.execute(
        "UPDATE mailbaks SET last_result = ?2, last_error = ?3 WHERE rel_path = ?1",
        params![rel_path, result, error],
    )?;
    Ok(())
}

/// A file or a folder holding backups moved or was renamed. Follows every row
/// at or under `old_path`, on the same drive or onto another one.
///
/// Never fails: the move already happened, so a registry that cannot be
/// updated is logged and left for [`rebuild_from_scan`] or the next open.
pub fn on_moved(
    conn: &Connection,
    from_drive: &str,
    old_path: &str,
    to_drive: &str,
    new_path: &str,
) {
    if let Err(err) = move_inner(conn, from_drive, old_path, to_drive, new_path) {
        tracing::warn!(error = %err, "could not follow an email backup through a move");
    }
}

fn move_inner(
    conn: &Connection,
    from_drive: &str,
    old_path: &str,
    to_drive: &str,
    new_path: &str,
) -> anyhow::Result<()> {
    let old_path = normalize_subject_path(old_path);
    let new_path = normalize_subject_path(new_path);
    if old_path.is_empty() {
        return Ok(());
    }
    let Some(from_root) = connected_root(conn, from_drive)? else {
        return Ok(());
    };
    let from = drive_db::open(&from_root)?;
    let rows: Vec<Entry> = list(&from)?
        .into_iter()
        .filter(|entry| path_contains(&old_path, &normalize_subject_path(&entry.rel_path)))
        .collect();
    if rows.is_empty() {
        return Ok(());
    }
    // The credential file is keyed by drive, path and file id, so a rename or
    // move must carry it to the new key. A best-effort failure leaves the
    // backup asking to sign in again, which is safe.
    let data_dir = crate::secrets::root_for(conn).ok();
    if from_drive == to_drive {
        let before = from.total_changes();
        let mut update = from.prepare("UPDATE mailbaks SET rel_path = ?2 WHERE rel_path = ?1")?;
        for entry in rows {
            let new_rel = repathed(&old_path, &new_path, &entry);
            update.execute(params![entry.rel_path, new_rel])?;
            move_credential(
                data_dir.as_deref(),
                from_drive,
                &entry.rel_path,
                to_drive,
                &new_rel,
                &entry.file_id,
            );
        }
        if from.total_changes() > before {
            crate::drives::ram_cache::note_drive_write(from_drive);
        }
        return Ok(());
    }
    // The target is where the file now is, so its drive must be connected.
    // Without it the rows wait on the old drive and are repathed by a later
    // open or rebuild.
    let Some(to_root) = connected_root(conn, to_drive)? else {
        return Ok(());
    };
    let to = drive_db::open(&to_root)?;
    let (from_before, to_before) = (from.total_changes(), to.total_changes());
    for entry in rows {
        let new_rel = repathed(&old_path, &new_path, &entry);
        to.execute(
            "INSERT INTO mailbaks
                 (file_id, rel_path, created_by, schedule, paused, last_result, last_error)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(rel_path) DO UPDATE SET
                 file_id = excluded.file_id,
                 created_by = excluded.created_by,
                 schedule = excluded.schedule,
                 paused = excluded.paused,
                 last_result = excluded.last_result,
                 last_error = excluded.last_error",
            params![
                entry.file_id,
                new_rel,
                entry.created_by,
                entry.schedule,
                entry.paused,
                entry.last_result,
                entry.last_error,
            ],
        )?;
        from.execute(
            "DELETE FROM mailbaks WHERE rel_path = ?1",
            params![entry.rel_path],
        )?;
        move_credential(
            data_dir.as_deref(),
            from_drive,
            &entry.rel_path,
            to_drive,
            &new_rel,
            &entry.file_id,
        );
    }
    if from.total_changes() > from_before {
        crate::drives::ram_cache::note_drive_write(from_drive);
    }
    if to.total_changes() > to_before {
        crate::drives::ram_cache::note_drive_write(to_drive);
    }
    Ok(())
}

/// Move the saved sign-in after a rename or move, when there is one.
fn move_credential(
    data_dir: Option<&Path>,
    from_drive: &str,
    from_path: &str,
    to_drive: &str,
    to_path: &str,
    file_id: &str,
) {
    let Some(data_dir) = data_dir else {
        return;
    };
    let from = crate::secrets::MailCredentialKey::new(from_drive, from_path, file_id);
    let to = crate::secrets::MailCredentialKey::new(to_drive, to_path, file_id);
    if let Err(err) = crate::secrets::move_mail_credential(data_dir, &from, &to) {
        tracing::warn!(error = %err, "could not move an email backup's saved sign-in");
    }
}

/// The row's new path after its prefix changed. `new_path` is empty when the
/// item moved to the drive root, so the joined path is normalized again.
fn repathed(old_path: &str, new_path: &str, entry: &Entry) -> String {
    let rel = normalize_subject_path(&entry.rel_path);
    normalize_subject_path(&format!("{new_path}{}", &rel[old_path.len()..]))
}

/// Drop a backup from the registry and remove its saved password.
///
/// Called when the file itself is deleted or stops being a backup. Returns
/// whether a row was there. Only this path's credential is removed: a copy at
/// another path has its own row and its own (or no) credential.
pub fn delete(
    conn: &Connection,
    data_dir: &Path,
    drive_id: &str,
    rel_path: &str,
) -> anyhow::Result<bool> {
    let Some(entry) = get(conn, rel_path)? else {
        return Ok(false);
    };
    let removed = conn.execute(
        "DELETE FROM mailbaks WHERE rel_path = ?1",
        params![entry.rel_path],
    )? > 0;
    remove_credential(data_dir, drive_id, &entry.rel_path, &entry.file_id);
    if removed {
        crate::drives::ram_cache::note_drive_write(drive_id);
    }
    Ok(removed)
}

/// Remove the saved sign-in for every backup a deleted account made. The
/// backup files stay on their drives; the next person who opens one must sign
/// in again instead of syncing the departed person's mailbox.
///
/// Best effort: a drive that is not mounted is skipped, and its credential is
/// left for the next reset. User deletion must not fail because a stick is
/// unplugged.
pub fn remove_credentials_created_by(
    data_dir: &Path,
    user_id: &str,
    conn: &Connection,
) -> anyhow::Result<()> {
    for drive in crate::db::list_drives(conn)? {
        if drive.mount_point.is_empty() {
            continue;
        }
        let Ok(drive_conn) = drive_db::open(Path::new(&drive.mount_point)) else {
            continue;
        };
        for entry in list(&drive_conn)? {
            if entry.created_by == user_id {
                remove_credential(data_dir, &drive.id, &entry.rel_path, &entry.file_id);
            }
        }
    }
    Ok(())
}

/// The item at `rel_path` left Files (it was trashed): drop every backup at or
/// under it and the passwords saved for them. Restoring the file later asks
/// the person to sign in again, which is what a restored backup should do.
///
/// Never fails: the file already moved, and a stale row only makes the
/// scheduler skip a path that is no longer there.
pub fn forget(conn: &Connection, drive_id: &str, rel_path: &str, data_dir: &Path) {
    if let Err(err) = forget_inner(conn, drive_id, rel_path, data_dir) {
        tracing::warn!(error = %err, "could not forget a deleted email backup");
    }
}

fn forget_inner(
    conn: &Connection,
    drive_id: &str,
    rel_path: &str,
    data_dir: &Path,
) -> anyhow::Result<()> {
    let Some(root) = connected_root(conn, drive_id)? else {
        return Ok(());
    };
    let rel_path = normalize_subject_path(rel_path);
    if rel_path.is_empty() {
        return Ok(());
    }
    let drive = drive_db::open(&root)?;
    let paths: Vec<String> = list(&drive)?
        .into_iter()
        .filter(|entry| path_contains(&rel_path, &normalize_subject_path(&entry.rel_path)))
        .map(|entry| entry.rel_path)
        .collect();
    for path in paths {
        delete(&drive, data_dir, drive_id, &path)?;
    }
    Ok(())
}

/// Rebuild the drive's table from the `.lunamailbak` files on it, and drop
/// rows whose file is really gone. Returns how many files it registered.
///
/// Modelled on `rebuild_from_manifests`: call it when a drive arrives and its
/// microdb may be new or lost. A file that is zero bytes or not a readable
/// backup yet is skipped, not an error; opening it registers it later.
pub fn rebuild_from_scan(root: &Path, drive_id: &str, data_dir: &Path, created_by: &str) -> usize {
    match rebuild_inner(root, drive_id, data_dir, created_by) {
        Ok(found) => found,
        Err(err) => {
            tracing::warn!(error = %err, "could not rebuild the email backup registry");
            0
        }
    }
}

fn rebuild_inner(
    root: &Path,
    drive_id: &str,
    data_dir: &Path,
    created_by: &str,
) -> anyhow::Result<usize> {
    let conn = drive_db::open(root)?;
    let before = conn.total_changes();
    let mut found = 0;
    for (path, rel_path) in scan(root) {
        let Some(file_id) = read_file_id(&path) else {
            continue;
        };
        if let Err(err) = register(&conn, &file_id, &rel_path, created_by) {
            tracing::warn!(error = %err, path = %rel_path, "could not register an email backup");
            continue;
        }
        found += 1;
    }
    // A row whose file is no longer on the drive is dead weight: the
    // scheduler would keep skipping it and its password would stay on disk.
    // Only a missing file is proof — an unreadable parent stays put.
    for entry in list(&conn)? {
        let Some(rel_path) = clean_rel(&entry.rel_path) else {
            continue;
        };
        let disk = root.join(crate::private::disk_rel(root, &rel_path));
        match std::fs::symlink_metadata(disk) {
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if let Err(err) = delete(&conn, data_dir, drive_id, &entry.rel_path) {
                    tracing::warn!(error = %err, "could not drop a missing email backup from the registry");
                }
            }
            // A permission error or an unmounted parent is not proof that the
            // file is gone; keeping the row and the credential is recoverable.
            Err(err) => {
                tracing::warn!(
                    error = %err,
                    path = %rel_path,
                    "kept an email backup row whose file could not be checked"
                );
            }
        }
    }
    if conn.total_changes() > before {
        crate::drives::ram_cache::note_drive_write(drive_id);
    }
    Ok(found)
}

/// Every `*.lunamailbak` file under `root`, as absolute path and drive-relative
/// path. Luna's own folders (trash, thumbnails, backups) are skipped, and
/// symlinks are never followed.
fn scan(root: &Path) -> Vec<(PathBuf, String)> {
    let mut out = Vec::new();
    let mut pending = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, rel)) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if Layout::is_luna_name(&name) {
                continue;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let child_rel = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            if kind.is_dir() {
                pending.push((entry.path(), child_rel));
            } else if kind.is_file() && has_backup_extension(&name) {
                out.push((entry.path(), child_rel));
            }
        }
    }
    out.sort_by(|a, b| a.1.cmp(&b.1));
    out
}

fn has_backup_extension(name: &str) -> bool {
    name.rsplit_once('.')
        .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case(EXTENSION))
}

/// The file's own id, read without creating or changing it. A zero-byte file
/// (created but not opened yet) and a file from a newer Luna answer None.
fn read_file_id(path: &Path) -> Option<String> {
    let conn = crate::mailbak::schema::open_readonly(path).ok()?;
    let id: String = conn
        .query_row("SELECT value FROM meta WHERE key = 'file_id'", [], |row| {
            row.get(0)
        })
        .optional()
        .ok()??;
    let id = id.trim().to_string();
    (!id.is_empty()).then_some(id)
}

/// Drop the saved password for one backup at one path. `secrets` checks that
/// the file id (which comes from a file anyone can write) is a plain name
/// before it joins it to the data directory.
fn remove_credential(data_dir: &Path, drive_id: &str, rel_path: &str, file_id: &str) {
    let key = crate::secrets::MailCredentialKey::new(drive_id, rel_path, file_id);
    if let Err(err) = crate::secrets::remove_mail_credential(data_dir, &key) {
        tracing::warn!(error = %err, "could not remove an email backup's saved password");
    }
}

/// The drive's mount point, when it is really there.
fn connected_root(conn: &Connection, drive_id: &str) -> anyhow::Result<Option<PathBuf>> {
    let Some(drive) = crate::db::get_drive(conn, drive_id)? else {
        return Ok(None);
    };
    if drive.mount_point.is_empty() || drive.state == "missing" || drive.state == "ejected" {
        return Ok(None);
    }
    Ok(Some(PathBuf::from(drive.mount_point)))
}

/// A drive-relative path with no `.` or empty parts. `..` is refused: a row
/// read from a microdb anyone can write must never leave the drive.
pub(crate) fn clean_rel(rel_path: &str) -> Option<String> {
    let cleaned = rel_path.trim().trim_matches('/');
    if cleaned.is_empty() || cleaned.split('/').any(|part| part == "..") {
        return None;
    }
    Some(normalize_subject_path(cleaned))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mailbak::auth::password::Credential;
    use luna_core::marker::{Marker, pick_prefix};

    fn save_credential(data_dir: &Path, drive_id: &str, rel_path: &str, file_id: &str) {
        let key = crate::secrets::MailCredentialKey::new(drive_id, rel_path, file_id);
        crate::secrets::save_mail_credential(data_dir, &key, &Credential::password("secret"))
            .unwrap();
    }

    fn has_credential(data_dir: &Path, drive_id: &str, rel_path: &str, file_id: &str) -> bool {
        let key = crate::secrets::MailCredentialKey::new(drive_id, rel_path, file_id);
        crate::secrets::load_mail_credential(data_dir, &key)
            .unwrap()
            .is_some()
    }

    fn new_drive(base: &Path, central: &Connection, label: &str) -> (String, PathBuf) {
        let id = uuid::Uuid::new_v4().to_string();
        let root = base.join(&id);
        std::fs::create_dir_all(&root).unwrap();
        let prefix = pick_prefix(&root).unwrap();
        drop(drive_db::create(&root, &Marker::new(id.clone(), label), &prefix).unwrap());
        crate::db::upsert_drive(
            central,
            &id,
            label,
            "as_is",
            "ext4",
            &id,
            root.to_str().unwrap(),
        )
        .unwrap();
        (id, root)
    }

    fn open_registry(root: &Path) -> crate::drives::drive_db::DriveConn {
        drive_db::open(root).unwrap()
    }

    fn write_backup(root: &Path, rel_path: &str, file_id: &str) -> PathBuf {
        let path = root.join(rel_path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let conn = crate::mailbak::schema::open(&path).unwrap();
        conn.execute(
            "INSERT INTO meta (key, value) VALUES ('file_id', ?1)",
            params![file_id],
        )
        .unwrap();
        path
    }

    #[test]
    fn register_then_list_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let central = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let (_, root) = new_drive(dir.path(), &central, "Mail");
        let conn = open_registry(&root);

        register(&conn, "id-b", "Mail/B.lunamailbak", "u1").unwrap();
        register(&conn, "id-a", "Mail/A.lunamailbak", "u2").unwrap();

        let rows = list(&conn).unwrap();
        assert_eq!(
            rows.iter().map(|r| r.rel_path.as_str()).collect::<Vec<_>>(),
            vec!["Mail/A.lunamailbak", "Mail/B.lunamailbak"]
        );
        let first = &rows[0];
        assert_eq!(first.file_id, "id-a");
        assert_eq!(first.created_by, "u2");
        assert_eq!(first.schedule, "1h");
        assert!(!first.paused);
        assert_eq!(first.last_result, None);
        assert_eq!(first.last_error, None);
    }

    #[test]
    fn register_at_a_new_path_is_a_copy_not_a_takeover() {
        let dir = tempfile::tempdir().unwrap();
        let central = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let (_, root) = new_drive(dir.path(), &central, "Mail");
        let conn = open_registry(&root);

        register(&conn, "id-a", "Mail/A.lunamailbak", "u1").unwrap();
        set_schedule(&conn, "Mail/A.lunamailbak", "6h").unwrap();
        set_paused(&conn, "Mail/A.lunamailbak", true).unwrap();
        record_result(
            &conn,
            "Mail/A.lunamailbak",
            "error",
            Some("Could not reach the server."),
        )
        .unwrap();

        // The same file id at a second path is a byte copy. It gets its own
        // row and must not repoint or reset the original.
        register(&conn, "id-a", "Archive/A.lunamailbak", "u2").unwrap();
        let original = get(&conn, "Mail/A.lunamailbak").unwrap().unwrap();
        assert_eq!(original.created_by, "u1", "the maker keeps the row");
        assert_eq!(original.schedule, "6h");
        assert!(original.paused);
        assert_eq!(original.last_result.as_deref(), Some("error"));
        assert_eq!(
            original.last_error.as_deref(),
            Some("Could not reach the server.")
        );

        let copy = get(&conn, "Archive/A.lunamailbak").unwrap().unwrap();
        assert_eq!(copy.file_id, "id-a");
        assert_eq!(copy.created_by, "u2");
        assert_eq!(copy.schedule, "1h");
        assert!(!copy.paused);
    }

    #[test]
    fn on_moved_follows_a_renamed_folder_and_leaves_others_alone() {
        let dir = tempfile::tempdir().unwrap();
        let central = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let (drive, root) = new_drive(dir.path(), &central, "Mail");
        let conn = open_registry(&root);
        register(&conn, "in-mail", "Mail/Fastmail.lunamailbak", "u1").unwrap();
        register(&conn, "mailer", "Mailer/Fastmail.lunamailbak", "u1").unwrap();

        on_moved(&central, &drive, "Mail", &drive, "Archive");

        let paths: Vec<String> = list(&conn)
            .unwrap()
            .into_iter()
            .map(|entry| entry.rel_path)
            .collect();
        assert_eq!(
            paths,
            vec![
                "Archive/Fastmail.lunamailbak",
                "Mailer/Fastmail.lunamailbak"
            ]
        );

        // Moving the folder to the drive root is a move to an empty path.
        on_moved(&central, &drive, "Archive", &drive, "");
        let paths: Vec<String> = list(&conn)
            .unwrap()
            .into_iter()
            .map(|entry| entry.rel_path)
            .collect();
        assert_eq!(
            paths,
            vec!["Fastmail.lunamailbak", "Mailer/Fastmail.lunamailbak"]
        );
    }

    #[test]
    fn on_moved_follows_a_renamed_backup_file() {
        let dir = tempfile::tempdir().unwrap();
        let central = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let (drive, root) = new_drive(dir.path(), &central, "Mail");
        let conn = open_registry(&root);
        register(&conn, "id-a", "Mail/Fastmail.lunamailbak", "u1").unwrap();

        on_moved(
            &central,
            &drive,
            "Mail/Fastmail.lunamailbak",
            &drive,
            "Mail/Maria.lunamailbak",
        );

        assert!(get(&conn, "Mail/Fastmail.lunamailbak").unwrap().is_none());
        assert_eq!(
            get(&conn, "Mail/Maria.lunamailbak")
                .unwrap()
                .unwrap()
                .rel_path,
            "Mail/Maria.lunamailbak"
        );
    }

    #[test]
    fn on_moved_moves_the_row_onto_the_new_drive() {
        let dir = tempfile::tempdir().unwrap();
        let central = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let (from, from_root) = new_drive(dir.path(), &central, "Mail");
        let (to, to_root) = new_drive(dir.path(), &central, "Shelf");
        let from_conn = open_registry(&from_root);
        register(&from_conn, "id-a", "Mail/Fastmail.lunamailbak", "u1").unwrap();
        set_schedule(&from_conn, "Mail/Fastmail.lunamailbak", "1d").unwrap();

        on_moved(&central, &from, "Mail", &to, "Backups/Mail");

        assert!(list(&from_conn).unwrap().is_empty());
        let moved = get(
            &open_registry(&to_root),
            "Backups/Mail/Fastmail.lunamailbak",
        )
        .unwrap()
        .unwrap();
        assert_eq!(moved.rel_path, "Backups/Mail/Fastmail.lunamailbak");
        assert_eq!(moved.schedule, "1d");
    }

    #[test]
    fn delete_drops_the_row_and_the_saved_password() {
        let dir = tempfile::tempdir().unwrap();
        let central = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let (drive, root) = new_drive(dir.path(), &central, "Mail");
        let conn = open_registry(&root);
        register(&conn, "id-a", "Mail/Fastmail.lunamailbak", "u1").unwrap();
        save_credential(dir.path(), &drive, "Mail/Fastmail.lunamailbak", "id-a");

        assert!(delete(&conn, dir.path(), &drive, "Mail/Fastmail.lunamailbak").unwrap());
        assert!(list(&conn).unwrap().is_empty());
        assert!(!has_credential(
            dir.path(),
            &drive,
            "Mail/Fastmail.lunamailbak",
            "id-a"
        ));
        assert!(!delete(&conn, dir.path(), &drive, "Mail/Fastmail.lunamailbak").unwrap());
    }

    #[test]
    fn a_copy_does_not_share_or_lose_the_original_credential() {
        let dir = tempfile::tempdir().unwrap();
        let central = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let (drive, root) = new_drive(dir.path(), &central, "Mail");
        let conn = open_registry(&root);
        register(&conn, "id-a", "Mail/Fastmail.lunamailbak", "u1").unwrap();
        register(&conn, "id-a", "Mail/Copy.lunamailbak", "u2").unwrap();
        save_credential(dir.path(), &drive, "Mail/Fastmail.lunamailbak", "id-a");

        assert!(
            !has_credential(dir.path(), &drive, "Mail/Copy.lunamailbak", "id-a"),
            "a copy must not inherit the original's sign-in"
        );
        assert!(delete(&conn, dir.path(), &drive, "Mail/Copy.lunamailbak").unwrap());
        assert!(
            has_credential(dir.path(), &drive, "Mail/Fastmail.lunamailbak", "id-a"),
            "deleting the copy must not remove the original's sign-in"
        );
    }

    #[test]
    fn a_rename_moves_the_saved_password_with_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let central = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let (drive, root) = new_drive(dir.path(), &central, "Mail");
        let conn = open_registry(&root);
        register(&conn, "id-a", "Mail/Fastmail.lunamailbak", "u1").unwrap();
        save_credential(dir.path(), &drive, "Mail/Fastmail.lunamailbak", "id-a");

        on_moved(
            &central,
            &drive,
            "Mail/Fastmail.lunamailbak",
            &drive,
            "Mail/Maria.lunamailbak",
        );

        assert!(!has_credential(
            dir.path(),
            &drive,
            "Mail/Fastmail.lunamailbak",
            "id-a"
        ));
        assert!(has_credential(
            dir.path(),
            &drive,
            "Mail/Maria.lunamailbak",
            "id-a"
        ));
    }

    #[test]
    fn forget_drops_every_backup_under_the_trashed_folder() {
        let dir = tempfile::tempdir().unwrap();
        let central = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let (drive, root) = new_drive(dir.path(), &central, "Mail");
        let conn = open_registry(&root);
        register(&conn, "id-a", "Mail/A.lunamailbak", "u1").unwrap();
        register(&conn, "id-b", "Mail/Old/B.lunamailbak", "u1").unwrap();
        register(&conn, "id-c", "Elsewhere/C.lunamailbak", "u1").unwrap();
        save_credential(dir.path(), &drive, "Mail/A.lunamailbak", "id-a");
        save_credential(dir.path(), &drive, "Mail/Old/B.lunamailbak", "id-b");
        save_credential(dir.path(), &drive, "Elsewhere/C.lunamailbak", "id-c");

        forget(&central, &drive, "Mail", dir.path());

        let left: Vec<String> = list(&conn)
            .unwrap()
            .into_iter()
            .map(|entry| entry.file_id)
            .collect();
        assert_eq!(left, vec!["id-c"]);
        assert!(!has_credential(
            dir.path(),
            &drive,
            "Mail/A.lunamailbak",
            "id-a"
        ));
        assert!(!has_credential(
            dir.path(),
            &drive,
            "Mail/Old/B.lunamailbak",
            "id-b"
        ));
        assert!(has_credential(
            dir.path(),
            &drive,
            "Elsewhere/C.lunamailbak",
            "id-c"
        ));
    }

    #[test]
    fn rebuild_finds_backups_and_reads_their_ids() {
        let dir = tempfile::tempdir().unwrap();
        let central = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let (drive, root) = new_drive(dir.path(), &central, "Mail");
        write_backup(&root, "Mail/Fastmail.lunamailbak", "id-a");
        write_backup(&root, "Mail/Deep/Gmail.lunamailbak", "id-b");
        // Named like a backup but not a working one: skipped, not an error.
        std::fs::write(root.join("Mail/broken.lunamailbak"), b"not sqlite").unwrap();
        // A backup inside the trash must never be read or registered.
        let trash_name = Layout::detect(&root).unwrap().trash_name();
        write_backup(&root, &format!("{trash_name}/Old.lunamailbak"), "id-trash");

        assert_eq!(rebuild_from_scan(&root, &drive, dir.path(), "u1"), 2);
        let paths: Vec<String> = list(&open_registry(&root))
            .unwrap()
            .into_iter()
            .map(|entry| entry.rel_path)
            .collect();
        assert_eq!(
            paths,
            vec!["Mail/Deep/Gmail.lunamailbak", "Mail/Fastmail.lunamailbak"]
        );
    }

    #[test]
    fn rebuild_drops_rows_whose_file_left_the_drive() {
        let dir = tempfile::tempdir().unwrap();
        let central = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let (drive, root) = new_drive(dir.path(), &central, "Mail");
        let path = write_backup(&root, "Mail/Fastmail.lunamailbak", "id-a");
        let conn = open_registry(&root);
        register(&conn, "id-a", "Mail/Fastmail.lunamailbak", "u1").unwrap();
        save_credential(dir.path(), &drive, "Mail/Fastmail.lunamailbak", "id-a");
        let trash = root.join(Layout::detect(&root).unwrap().trash_name());
        std::fs::create_dir_all(&trash).unwrap();
        std::fs::rename(&path, trash.join("1700000000-Fastmail.lunamailbak")).unwrap();

        assert_eq!(rebuild_from_scan(&root, &drive, dir.path(), "u1"), 0);
        assert!(list(&conn).unwrap().is_empty());
        assert!(!has_credential(
            dir.path(),
            &drive,
            "Mail/Fastmail.lunamailbak",
            "id-a"
        ));
    }

    #[test]
    fn deleting_a_user_removes_only_their_mail_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let central = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let (drive, root) = new_drive(dir.path(), &central, "Mail");
        let conn = open_registry(&root);
        register(&conn, "f-alice", "alice.lunamailbak", "alice").unwrap();
        register(&conn, "f-bob", "bob.lunamailbak", "bob").unwrap();
        save_credential(dir.path(), &drive, "alice.lunamailbak", "f-alice");
        save_credential(dir.path(), &drive, "bob.lunamailbak", "f-bob");

        remove_credentials_created_by(dir.path(), "alice", &central).unwrap();

        assert!(!has_credential(
            dir.path(),
            &drive,
            "alice.lunamailbak",
            "f-alice"
        ));
        assert!(has_credential(
            dir.path(),
            &drive,
            "bob.lunamailbak",
            "f-bob"
        ));
    }
}

//! Per-user recent items tracking in each drive's SQLite microdb.
//!
//! When files or folders are visited, they are recorded into `user_recents`
//! on that drive. When a file or folder is moved or renamed, its recent entries
//! are updated (across drive databases when the move crosses drives) and
//! deduplicated. When a file is trashed or deleted, its recent entries are
//! removed. Drives are never recents: opening a drive root records nothing.

use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use crate::access::normalize_subject_path;

/// How many recent items Luna keeps and shows per user.
///
/// The API returns and Home card shows the same 15, so keeping more
/// would only add rows nothing reads — and every row is a path on the Luna's
/// own disk, which drive encryption does not cover.
pub const RECENTS_LIMIT_PER_USER: usize = 15;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RecentItem {
    pub kind: String,
    #[serde(rename = "driveId", alias = "drive_id")]
    pub drive_id: String,
    pub path: String,
    pub at: i64,
}

fn is_trash(path: &str) -> bool {
    let alias = super::TRASH_API_ALIAS;
    path == alias || path.starts_with(&format!("{alias}/"))
}

/// Record an accessed item for `user_id` in this drive's database.
pub fn record(
    conn: &Connection,
    user_id: &str,
    drive_id: &str,
    path: &str,
    kind: &str,
    now_ms: i64,
) -> anyhow::Result<()> {
    let path = normalize_subject_path(path);
    // An empty path is a drive root, and drives are never recent items.
    if path.is_empty() || is_trash(&path) || drive_id.is_empty() || user_id.is_empty() {
        return Ok(());
    }
    let kind = match kind {
        "file" | "folder" => kind,
        _ => "file",
    };
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO user_recents (user_id, drive_id, path, kind, accessed_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(user_id, path) DO UPDATE SET
            drive_id = excluded.drive_id,
            accessed_at = excluded.accessed_at,
            kind = excluded.kind",
        params![user_id, drive_id, path, kind, now_ms],
    )?;

    // Keep table small per user
    tx.execute(
        "DELETE FROM user_recents
         WHERE user_id = ?1
           AND rowid NOT IN (
               SELECT rowid FROM user_recents
               WHERE user_id = ?1
               ORDER BY accessed_at DESC
               LIMIT ?2
           )",
        params![user_id, RECENTS_LIMIT_PER_USER as i64],
    )?;
    tx.commit()?;
    Ok(())
}

/// Retarget recents after a move or rename.
/// Merges duplicates if the target path is already recorded for that user,
/// keeping the newer timestamp. `old_conn` and `new_conn` are the source and
/// destination drive databases (the same connection for a same-drive move).
pub fn repath(
    old_conn: &Connection,
    old_drive: &str,
    old_path: &str,
    new_conn: &Connection,
    new_drive: &str,
    new_path: &str,
) -> anyhow::Result<()> {
    let old_path = normalize_subject_path(old_path);
    let new_path = normalize_subject_path(new_path);
    if old_path.is_empty()
        || new_path.is_empty()
        || is_trash(&old_path)
        || is_trash(&new_path)
        || (old_drive == new_drive && old_path == new_path)
    {
        return Ok(());
    }

    let (from, to) = crate::files::index::subtree_bounds(&old_path);
    let rows: Vec<(String, String, String, i64)> = {
        let mut stmt = old_conn.prepare_cached(
            "SELECT user_id, path, kind, accessed_at
             FROM user_recents
             WHERE drive_id = ?1 AND (path = ?2 OR (path >= ?3 AND path < ?4))",
        )?;
        stmt.query_map(params![old_drive, old_path, from, to], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?
    };
    if rows.is_empty() {
        return Ok(());
    }

    let targets: Vec<(String, String, String, i64, String)> = rows
        .into_iter()
        .map(|(user_id, current_path, kind, accessed_at)| {
            let suffix = &current_path[old_path.len()..];
            let target_path = format!("{new_path}{suffix}");
            (user_id, current_path, kind, accessed_at, target_path)
        })
        .collect();

    if std::ptr::eq(old_conn, new_conn) {
        let tx = old_conn.unchecked_transaction()?;
        {
            let mut del = tx.prepare(
                "DELETE FROM user_recents WHERE user_id = ?1 AND drive_id = ?2 AND path = ?3",
            )?;
            let mut ins = tx.prepare(
                "INSERT INTO user_recents (user_id, drive_id, path, kind, accessed_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(user_id, path) DO UPDATE SET
                    drive_id = excluded.drive_id,
                    accessed_at = max(user_recents.accessed_at, excluded.accessed_at)",
            )?;
            for (user_id, current_path, kind, accessed_at, target_path) in targets {
                del.execute(params![user_id, old_drive, current_path])?;
                ins.execute(params![user_id, new_drive, target_path, kind, accessed_at])?;
            }
        }
        tx.commit()?;
    } else {
        let old_tx = old_conn.unchecked_transaction()?;
        {
            let mut del = old_tx.prepare(
                "DELETE FROM user_recents WHERE user_id = ?1 AND drive_id = ?2 AND path = ?3",
            )?;
            for (user_id, current_path, _, _, _) in &targets {
                del.execute(params![user_id, old_drive, current_path])?;
            }
        }
        old_tx.commit()?;

        let new_tx = new_conn.unchecked_transaction()?;
        {
            let mut ins = new_tx.prepare(
                "INSERT INTO user_recents (user_id, drive_id, path, kind, accessed_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(user_id, path) DO UPDATE SET
                    drive_id = excluded.drive_id,
                    accessed_at = max(user_recents.accessed_at, excluded.accessed_at)",
            )?;
            for (user_id, _, kind, accessed_at, target_path) in &targets {
                ins.execute(params![user_id, new_drive, target_path, kind, accessed_at])?;
            }
        }
        new_tx.commit()?;
    }

    Ok(())
}

/// Delete recents at or under `path` in this drive's database (e.g. when trashed).
pub fn drop_under(conn: &Connection, path: &str) -> anyhow::Result<usize> {
    let path = normalize_subject_path(path);
    if path.is_empty() {
        return Ok(0);
    }
    let (from, to) = crate::files::index::subtree_bounds(&path);
    let count = conn.execute(
        "DELETE FROM user_recents
         WHERE path = ?1 OR (path >= ?2 AND path < ?3)",
        params![path, from, to],
    )?;
    Ok(count)
}

/// Remove a single item from a user's recents in this drive's database.
pub fn remove(conn: &Connection, user_id: &str, path: &str) -> anyhow::Result<usize> {
    let path = normalize_subject_path(path);
    let count = conn.execute(
        "DELETE FROM user_recents WHERE user_id = ?1 AND path = ?2",
        params![user_id, path],
    )?;
    Ok(count)
}

/// Clear all recents for a user in this drive's database.
pub fn clear_user(conn: &Connection, user_id: &str) -> anyhow::Result<usize> {
    let count = conn.execute(
        "DELETE FROM user_recents WHERE user_id = ?1",
        params![user_id],
    )?;
    Ok(count)
}

/// Rows for `user_id` in this drive's database, newest first.
/// Each row is `(drive_id, path, kind, accessed_at)`.
pub fn list_for_user(
    conn: &Connection,
    user_id: &str,
) -> anyhow::Result<Vec<(String, String, String, i64)>> {
    let mut stmt = conn.prepare_cached(
        "SELECT drive_id, path, kind, accessed_at
         FROM user_recents
         WHERE user_id = ?1
         ORDER BY accessed_at DESC",
    )?;
    let rows = stmt.query_map(params![user_id], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// Apply deletes and retargeted inserts for one user in a single transaction
/// on this drive's database.
pub fn apply_changes(
    conn: &Connection,
    user_id: &str,
    deletes: &[(String, String)],
    upserts: &[(String, String, String, i64)],
) -> anyhow::Result<()> {
    if deletes.is_empty() && upserts.is_empty() {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    {
        let mut del = tx.prepare(
            "DELETE FROM user_recents WHERE user_id = ?1 AND drive_id = ?2 AND path = ?3",
        )?;
        for (drive_id, path) in deletes {
            del.execute(params![user_id, drive_id, path])?;
        }
        let mut ins = tx.prepare(
            "INSERT INTO user_recents (user_id, drive_id, path, kind, accessed_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(user_id, path) DO UPDATE SET
                drive_id = excluded.drive_id,
                accessed_at = max(user_recents.accessed_at, excluded.accessed_at)",
        )?;
        for (drive_id, path, kind, at) in upserts {
            ins.execute(params![user_id, drive_id, path, kind, at])?;
        }
    }
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::drives::drive_db::migrate_schema(&conn).unwrap();
        conn
    }

    #[test]
    fn record_ignores_a_drive_root() {
        let conn = test_conn();
        record(&conn, "user1", "d1", "", "drive", 1000).unwrap();
        record(&conn, "user1", "d1", "Docs", "folder", 2000).unwrap();

        let paths: Vec<String> = conn
            .prepare("SELECT path FROM user_recents WHERE user_id = 'user1'")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(paths, vec!["Docs".to_string()]);
    }

    #[test]
    fn record_and_repath_renamed_file_without_duplicates() {
        let conn = test_conn();
        record(&conn, "user1", "d1", "whiteboard.excalidraw", "file", 1000).unwrap();

        // Also simulate user accessing 67.excalidraw at a later time
        record(&conn, "user1", "d1", "67.excalidraw", "file", 2000).unwrap();

        // Now repath whiteboard.excalidraw -> 67.excalidraw
        repath(
            &conn,
            "d1",
            "whiteboard.excalidraw",
            &conn,
            "d1",
            "67.excalidraw",
        )
        .unwrap();

        // There should be only ONE entry for 67.excalidraw and 0 for whiteboard.excalidraw
        let mut stmt = conn
            .prepare("SELECT path, accessed_at FROM user_recents WHERE user_id = 'user1'")
            .unwrap();
        let rows: Vec<(String, i64)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();

        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].0, "67.excalidraw");
        assert_eq!(rows[0].1, 2000); // kept maximum timestamp
    }

    #[test]
    fn repath_moves_folder_tree() {
        let conn = test_conn();
        record(&conn, "user1", "d1", "projects/a.txt", "file", 1000).unwrap();
        record(&conn, "user1", "d1", "projects/b.txt", "file", 1500).unwrap();
        record(&conn, "user1", "d1", "other/c.txt", "file", 2000).unwrap();

        repath(&conn, "d1", "projects", &conn, "d1", "archive/projects").unwrap();

        let mut stmt = conn
            .prepare("SELECT path FROM user_recents WHERE user_id = 'user1' ORDER BY path")
            .unwrap();
        let paths: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();

        assert_eq!(
            paths,
            vec![
                "archive/projects/a.txt".to_string(),
                "archive/projects/b.txt".to_string(),
                "other/c.txt".to_string(),
            ]
        );
    }

    #[test]
    fn repath_moves_across_drive_databases() {
        let old = test_conn();
        let new = test_conn();
        record(&old, "user1", "d1", "notes/a.txt", "file", 1000).unwrap();
        repath(&old, "d1", "notes", &new, "d2", "archive/notes").unwrap();
        assert!(list_for_user(&old, "user1").unwrap().is_empty());
        let rows = list_for_user(&new, "user1").unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].0, "d2");
        assert_eq!(rows[0].1, "archive/notes/a.txt");
    }

    #[test]
    fn drop_under_removes_trashed_items() {
        let conn = test_conn();
        record(&conn, "user1", "d1", "notes/quick.md", "file", 1000).unwrap();
        record(&conn, "user2", "d1", "notes/quick.md", "file", 1050).unwrap();
        record(&conn, "user1", "d1", "docs/keep.md", "file", 2000).unwrap();

        let dropped = drop_under(&conn, "notes").unwrap();
        assert_eq!(dropped, 2);

        let mut stmt = conn
            .prepare("SELECT path FROM user_recents ORDER BY path")
            .unwrap();
        let paths: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();

        assert_eq!(paths, vec!["docs/keep.md".to_string()]);
    }
}

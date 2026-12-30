//! One-time notices about a drive.
//!
//! A notice records something that happened once — Luna opened a drive that
//! was not shut down properly — and is delivered to everyone who can see that
//! drive. Each person dismisses it for themselves, and it expires on its own,
//! so an untouched notice never piles up. A standing problem is not a notice:
//! that belongs in "Needs you" or the system health checks.
//!
//! The drive-repair event comes from [`crate::drives::fsck`], which records
//! what the check found when the drive was mounted. Publishing happens where
//! that mount is followed by a database write, in [`crate::drives`].

use std::path::Path;

use rusqlite::{Connection, OptionalExtension, Row, params};

use crate::drives::fsck::{self, Outcome};

/// How long a notice stays visible to someone who has not dismissed it.
pub const NOTICE_TTL_SECS: i64 = 7 * 24 * 60 * 60;

/// A drive Luna opened after it was not shut down properly.
pub const DRIVE_REPAIR: &str = "drive_repair";

/// Luna's own software was updated. Delivered to Admins only.
pub const LUNA_UPDATED: &str = "luna_updated";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoticeRow {
    pub id: String,
    pub kind: String,
    pub drive_id: String,
    /// The event as JSON; the web UI turns it into words.
    pub data: String,
    pub created_at: i64,
}

pub fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS notices (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            drive_id TEXT NOT NULL DEFAULT '',
            data TEXT NOT NULL DEFAULT '{}',
            created_at INTEGER NOT NULL,
            expires_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS notices_drive_kind ON notices (drive_id, kind);
        CREATE TABLE IF NOT EXISTS notice_dismissals (
            notice_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            dismissed_at INTEGER NOT NULL,
            PRIMARY KEY (notice_id, user_id)
        );",
    )
}

/// Record what the last check of the drive mounted at `mount_point` found, as a
/// notice for `drive_id`. Silent when the check was clean. A live notice of the
/// same kind with the same outcome is left alone, so a drive that comes back
/// dirty again while the notice is still up does not tell everyone twice; a
/// different outcome (Luna found nothing, then later had to fix something) is a
/// new fact and replaces it, so everyone hears about it again.
pub fn publish_drive_repair(
    conn: &Connection,
    drive_id: &str,
    mount_point: &str,
) -> anyhow::Result<()> {
    let Some(outcome) = fsck::outcome_at(Path::new(mount_point)) else {
        return Ok(());
    };
    let outcome = match outcome {
        Outcome::Checked => "checked",
        Outcome::Repaired => "repaired",
        Outcome::Unrepaired => "unrepaired",
        Outcome::Clean => return Ok(()),
    };
    let now = crate::db::now_unix();
    let data = serde_json::json!({ "outcome": outcome }).to_string();
    if let Some(live) = live_for(conn, DRIVE_REPAIR, drive_id, now)? {
        if same_outcome(&live.data, outcome) {
            return Ok(());
        }
        conn.execute(
            "DELETE FROM notice_dismissals WHERE notice_id = ?1",
            params![live.id],
        )?;
        conn.execute("DELETE FROM notices WHERE id = ?1", params![live.id])?;
    }
    conn.execute(
        "INSERT INTO notices (id, kind, drive_id, data, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            uuid::Uuid::new_v4().to_string(),
            DRIVE_REPAIR,
            drive_id,
            data,
            now,
            now + NOTICE_TTL_SECS
        ],
    )?;
    Ok(())
}

/// Record that Luna now runs `version`. Only the newest completion notice is
/// kept, so two updates close together do not stack up on the dashboard.
pub fn publish_luna_updated(conn: &Connection, version: &str, notes: &str) -> anyhow::Result<()> {
    let version = version.trim();
    if version.is_empty() {
        return Ok(());
    }
    let old_ids: Vec<String> = {
        let mut stmt = conn.prepare("SELECT id FROM notices WHERE kind = ?1 AND drive_id = ''")?;
        let rows = stmt.query_map(params![LUNA_UPDATED], |row| row.get(0))?;
        rows.collect::<rusqlite::Result<Vec<String>>>()?
    };
    for id in old_ids {
        conn.execute(
            "DELETE FROM notice_dismissals WHERE notice_id = ?1",
            params![id],
        )?;
    }
    conn.execute(
        "DELETE FROM notices WHERE kind = ?1 AND drive_id = ''",
        params![LUNA_UPDATED],
    )?;
    let now = crate::db::now_unix();
    let data = serde_json::json!({ "version": version, "notes": notes }).to_string();
    conn.execute(
        "INSERT INTO notices (id, kind, drive_id, data, created_at, expires_at)
         VALUES (?1, ?2, '', ?3, ?4, ?5)",
        params![
            uuid::Uuid::new_v4().to_string(),
            LUNA_UPDATED,
            data,
            now,
            now + NOTICE_TTL_SECS
        ],
    )?;
    Ok(())
}

/// Does this stored event already say `outcome`?
fn same_outcome(data: &str, outcome: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(data)
        .ok()
        .and_then(|value| value.get("outcome")?.as_str().map(str::to_owned))
        .is_some_and(|stored| stored == outcome)
}

/// The live notice of `kind` for `drive_id`, if there is one.
fn live_for(
    conn: &Connection,
    kind: &str,
    drive_id: &str,
    now: i64,
) -> anyhow::Result<Option<NoticeRow>> {
    Ok(conn
        .query_row(
            "SELECT id, kind, drive_id, data, created_at FROM notices
             WHERE kind = ?1 AND drive_id = ?2
               AND (expires_at IS NULL OR expires_at > ?3)
             ORDER BY created_at DESC
             LIMIT 1",
            params![kind, drive_id, now],
            row_to_notice,
        )
        .optional()?)
}

/// Every notice that has not expired yet, newest first.
pub fn list_live(conn: &Connection, now: i64) -> anyhow::Result<Vec<NoticeRow>> {
    let mut stmt = conn.prepare(
        "SELECT id, kind, drive_id, data, created_at FROM notices
         WHERE expires_at IS NULL OR expires_at > ?1
         ORDER BY created_at DESC, id",
    )?;
    let rows = stmt.query_map(params![now], row_to_notice)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn get(conn: &Connection, id: &str) -> anyhow::Result<Option<NoticeRow>> {
    Ok(conn
        .query_row(
            "SELECT id, kind, drive_id, data, created_at FROM notices WHERE id = ?1",
            params![id],
            row_to_notice,
        )
        .optional()?)
}

pub fn is_dismissed(conn: &Connection, notice_id: &str, user_id: &str) -> anyhow::Result<bool> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM notice_dismissals WHERE notice_id = ?1 AND user_id = ?2",
        params![notice_id, user_id],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

pub fn dismiss(conn: &Connection, notice_id: &str, user_id: &str, now: i64) -> anyhow::Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO notice_dismissals (notice_id, user_id, dismissed_at)
         VALUES (?1, ?2, ?3)",
        params![notice_id, user_id, now],
    )?;
    Ok(())
}

fn row_to_notice(row: &Row<'_>) -> rusqlite::Result<NoticeRow> {
    Ok(NoticeRow {
        id: row.get(0)?,
        kind: row.get(1)?,
        drive_id: row.get(2)?,
        data: row.get(3)?,
        created_at: row.get(4)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn
    }

    #[test]
    fn a_checked_drive_becomes_a_notice_and_a_clean_one_does_not() {
        let conn = test_conn();
        fsck::record(Path::new("/m/a"), Outcome::Checked);
        publish_drive_repair(&conn, "d1", "/m/a").unwrap();
        let live = list_live(&conn, crate::db::now_unix()).unwrap();
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].kind, DRIVE_REPAIR);
        assert_eq!(live[0].drive_id, "d1");
        assert!(live[0].data.contains("checked"));

        fsck::record(Path::new("/m/b"), Outcome::Clean);
        publish_drive_repair(&conn, "d2", "/m/b").unwrap();
        assert_eq!(list_live(&conn, crate::db::now_unix()).unwrap().len(), 1);
    }

    #[test]
    fn one_live_notice_per_drive_until_the_outcome_changes() {
        let conn = test_conn();
        fsck::record(Path::new("/m/a"), Outcome::Repaired);
        publish_drive_repair(&conn, "d1", "/m/a").unwrap();
        publish_drive_repair(&conn, "d1", "/m/a").unwrap();
        let live = list_live(&conn, crate::db::now_unix()).unwrap();
        assert_eq!(live.len(), 1);
        assert!(live[0].data.contains("repaired"));

        // A different outcome is a new fact: it replaces the old notice and
        // starts again for everyone, including someone who had dismissed it.
        dismiss(&conn, &live[0].id, "u1", crate::db::now_unix()).unwrap();
        fsck::record(Path::new("/m/a"), Outcome::Unrepaired);
        publish_drive_repair(&conn, "d1", "/m/a").unwrap();
        let live = list_live(&conn, crate::db::now_unix()).unwrap();
        assert_eq!(live.len(), 1);
        assert!(live[0].data.contains("unrepaired"));
        assert!(!is_dismissed(&conn, &live[0].id, "u1").unwrap());
    }

    #[test]
    fn a_notice_past_its_ttl_is_not_listed_and_does_not_block_a_new_one() {
        let conn = test_conn();
        let now = crate::db::now_unix();
        conn.execute(
            "INSERT INTO notices (id, kind, drive_id, data, created_at, expires_at)
             VALUES ('old', ?1, 'd1', '{}', ?2, ?2)",
            params![DRIVE_REPAIR, now - NOTICE_TTL_SECS],
        )
        .unwrap();
        assert!(list_live(&conn, now).unwrap().is_empty());

        fsck::record(Path::new("/m/a"), Outcome::Repaired);
        publish_drive_repair(&conn, "d1", "/m/a").unwrap();
        assert_eq!(list_live(&conn, now).unwrap().len(), 1);
    }

    #[test]
    fn dismissing_is_per_person_and_keeps_the_notice_for_everyone_else() {
        let conn = test_conn();
        fsck::record(Path::new("/m/a"), Outcome::Repaired);
        publish_drive_repair(&conn, "d1", "/m/a").unwrap();
        let notice = list_live(&conn, crate::db::now_unix()).unwrap().remove(0);

        dismiss(&conn, &notice.id, "u1", crate::db::now_unix()).unwrap();
        dismiss(&conn, &notice.id, "u1", crate::db::now_unix()).unwrap();
        assert!(is_dismissed(&conn, &notice.id, "u1").unwrap());
        assert!(!is_dismissed(&conn, &notice.id, "u2").unwrap());
        assert_eq!(list_live(&conn, crate::db::now_unix()).unwrap().len(), 1);
    }
}

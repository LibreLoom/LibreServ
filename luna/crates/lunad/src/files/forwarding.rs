//! Forwarding addresses for moved and renamed files, stored in each source
//! drive's `.luna-<uuid>.sqlite3` microdb.
//!
//! In-app links name a file by path (`/drives/<id>?path=…&file=…`), so a
//! move or rename would strand every bookmark, recent and copied URL that
//! pointed at it. Every move Luna performs already funnels through
//! `access::repath_subjects_move` (API rename/move, move jobs, WebDAV);
//! that function records `old -> new` on the old drive's microdb, and the
//! resolve endpoint follows the trail when a link lands on a missing path.
//!
//! Rules:
//! - A real file at a path always wins: resolution is only asked for paths
//!   that no longer exist, and it stops at the first hop that does.
//! - A folder move forwards everything under it (longest prefix wins).
//! - Trash is not a destination: trashing a file ends its trail.
//! - Entries expire after [`FORWARD_TTL_SECS`] so the table stays small.

use rusqlite::{Connection, OptionalExtension, params};

use crate::access::normalize_subject_path;

/// How long a forwarding address is kept.
pub const FORWARD_TTL_SECS: i64 = 365 * 24 * 60 * 60;

/// Hops followed before giving up (guards against cycles like A->B->A).
const MAX_HOPS: usize = 16;

fn is_trash(path: &str) -> bool {
    let alias = super::TRASH_API_ALIAS;
    path == alias || path.starts_with(&format!("{alias}/"))
}

/// Remember that `(old_drive, old_path)` now lives at `(new_drive, new_path)`.
/// Writes to the source drive's microdb. Moves into or out of trash are not
/// forwarded. A later move away from the same path replaces the earlier entry.
pub fn record(
    central: &Connection,
    old_drive: &str,
    old_path: &str,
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
    let Some(drive_conn) = crate::files::drive_db_for(central, old_drive) else {
        return Ok(());
    };
    record_on_drive(&drive_conn, old_drive, &old_path, new_drive, &new_path)
}

/// [`record`] against a source drive connection already in hand.
pub(crate) fn record_on_drive(
    conn: &Connection,
    old_drive: &str,
    old_path: &str,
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
    let now = crate::db::now_unix();
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO path_moves (old_path, new_drive, new_path, moved_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(old_path) DO UPDATE SET
            new_drive = excluded.new_drive,
            new_path = excluded.new_path,
            moved_at = excluded.moved_at",
        params![old_path, new_drive, new_path, now],
    )?;
    tx.execute(
        "DELETE FROM path_moves WHERE moved_at < ?1",
        params![now - FORWARD_TTL_SECS],
    )?;
    tx.commit()?;
    Ok(())
}

/// One hop: the newest forwarding entry covering `path` (the path itself or
/// its closest moved ancestor), with the remainder carried over.
fn next_hop(conn: &Connection, path: &str) -> anyhow::Result<Option<(String, String)>> {
    let row = conn
        .query_row(
            "SELECT old_path, new_drive, new_path FROM path_moves
             WHERE old_path = ?1
                OR substr(?1, 1, length(old_path) + 1) = old_path || '/'
             ORDER BY length(old_path) DESC
             LIMIT 1",
            params![path],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    Ok(row.map(|(old, new_drive, new_path)| {
        let suffix = &path[old.len()..];
        (new_drive, format!("{new_path}{suffix}"))
    }))
}

/// Follow the trail from a missing `(drive_id, path)` to the first hop where
/// `exists` says something is really there. `None` when there is no trail,
/// it ends somewhere empty (trashed, deleted, drive gone, unmounted) or it
/// loops.
pub fn resolve(
    central: &Connection,
    drive_id: &str,
    path: &str,
    mut exists: impl FnMut(&str, &str) -> bool,
) -> anyhow::Result<Option<(String, String)>> {
    let mut drive = drive_id.to_string();
    let mut path = normalize_subject_path(path);
    if path.is_empty() {
        return Ok(None);
    }
    let mut seen = std::collections::HashSet::new();
    seen.insert((drive.clone(), path.clone()));
    for _ in 0..MAX_HOPS {
        let Some(drive_conn) = crate::files::drive_db_for(central, &drive) else {
            return Ok(None);
        };
        let Some((next_drive, next_path)) = next_hop(&drive_conn, &path)? else {
            return Ok(None);
        };
        if !seen.insert((next_drive.clone(), next_path.clone())) {
            return Ok(None);
        }
        if exists(&next_drive, &next_path) {
            return Ok(Some((next_drive, next_path)));
        }
        drive = next_drive;
        path = next_path;
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        _dir: tempfile::TempDir,
        central: Connection,
        roots: std::collections::HashMap<String, std::path::PathBuf>,
    }

    impl Fixture {
        fn new(drives: &[&str]) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let central = crate::db::open(&dir.path().join("luna.db")).unwrap();
            let mut roots = std::collections::HashMap::new();
            for id in drives {
                let root = dir.path().join(id);
                std::fs::create_dir_all(&root).unwrap();
                let prefix = luna_core::marker::pick_prefix(&root).unwrap();
                crate::drives::drive_db::create(
                    &root,
                    &luna_core::marker::Marker::new(*id, *id),
                    &prefix,
                )
                .unwrap();
                crate::db::upsert_drive(
                    &central,
                    id,
                    id,
                    "as_is",
                    "ext4",
                    "sd",
                    root.to_str().unwrap(),
                )
                .unwrap();
                roots.insert((*id).to_string(), root);
            }
            Self {
                _dir: dir,
                central,
                roots,
            }
        }

        fn conn(&self, id: &str) -> Connection {
            crate::files::drive_db_for(&self.central, id).unwrap()
        }
    }

    fn at<'a>(live: &'a [(&'a str, &'a str)]) -> impl FnMut(&str, &str) -> bool + 'a {
        move |d, p| live.iter().any(|(ld, lp)| *ld == d && *lp == p)
    }

    #[test]
    fn a_renamed_file_forwards_to_its_new_name() {
        let f = Fixture::new(&["d"]);
        record(&f.central, "d", "docs/report.pdf", "d", "docs/final.pdf").unwrap();
        let hit = resolve(
            &f.central,
            "d",
            "docs/report.pdf",
            at(&[("d", "docs/final.pdf")]),
        )
        .unwrap();
        assert_eq!(hit, Some(("d".into(), "docs/final.pdf".into())));
    }

    #[test]
    fn a_moved_folder_forwards_everything_under_it() {
        let f = Fixture::new(&["d"]);
        record(&f.central, "d", "Taxes", "d", "Archive/Taxes").unwrap();
        let hit = resolve(
            &f.central,
            "d",
            "Taxes/2024/w2.pdf",
            at(&[("d", "Archive/Taxes/2024/w2.pdf")]),
        )
        .unwrap();
        assert_eq!(hit, Some(("d".into(), "Archive/Taxes/2024/w2.pdf".into())));
        // A sibling that merely shares the prefix is not forwarded.
        assert_eq!(resolve(&f.central, "d", "Taxes2/x", at(&[])).unwrap(), None);
    }

    #[test]
    fn chains_follow_across_drives() {
        let f = Fixture::new(&["a", "b"]);
        record(&f.central, "a", "x.txt", "a", "y.txt").unwrap();
        record(&f.central, "a", "y.txt", "b", "inbox/y.txt").unwrap();
        let hit = resolve(
            &f.central,
            "a",
            "x.txt",
            at(&[("b", "inbox/y.txt")]),
        )
        .unwrap();
        assert_eq!(hit, Some(("b".into(), "inbox/y.txt".into())));
    }

    #[test]
    fn the_closest_moved_ancestor_wins() {
        let f = Fixture::new(&["d"]);
        record(&f.central, "d", "a", "d", "moved-a").unwrap();
        record(&f.central, "d", "a/b", "d", "moved-b").unwrap();
        let hit = resolve(
            &f.central,
            "d",
            "a/b/c.txt",
            at(&[("d", "moved-b/c.txt")]),
        )
        .unwrap();
        assert_eq!(hit, Some(("d".into(), "moved-b/c.txt".into())));
    }

    #[test]
    fn a_trail_that_ends_nowhere_or_loops_resolves_to_nothing() {
        let f = Fixture::new(&["d"]);
        record(&f.central, "d", "p", "d", "q").unwrap();
        assert_eq!(resolve(&f.central, "d", "p", at(&[])).unwrap(), None);
        record(&f.central, "d", "q", "d", "p").unwrap();
        assert_eq!(resolve(&f.central, "d", "p", at(&[])).unwrap(), None);
    }

    #[test]
    fn trash_is_not_a_forwarding_address() {
        let f = Fixture::new(&["d"]);
        record(&f.central, "d", "a.txt", "d", ".luna-trash/a.txt").unwrap();
        record(&f.central, "d", ".luna-trash/b.txt", "d", "b.txt").unwrap();
        let count: i64 = f
            .conn("d")
            .query_row("SELECT COUNT(*) FROM path_moves", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn the_latest_move_from_a_path_wins() {
        let f = Fixture::new(&["d"]);
        record(&f.central, "d", "a", "d", "b").unwrap();
        record(&f.central, "d", "a", "d", "c").unwrap();
        let hit = resolve(&f.central, "d", "a", at(&[("d", "b"), ("d", "c")])).unwrap();
        assert_eq!(hit, Some(("d".into(), "c".into())));
    }

    #[test]
    fn old_entries_expire() {
        let f = Fixture::new(&["d"]);
        let conn = f.conn("d");
        conn.execute(
            "INSERT INTO path_moves (old_path, new_drive, new_path, moved_at)
             VALUES ('old', 'd', 'new', ?1)",
            params![crate::db::now_unix() - FORWARD_TTL_SECS - 10],
        )
        .unwrap();
        record(&f.central, "d", "x", "d", "y").unwrap();
        assert_eq!(resolve(&f.central, "d", "old", at(&[("d", "new")])).unwrap(), None);
    }

    #[test]
    fn an_unmounted_drive_resolves_to_nothing() {
        let f = Fixture::new(&["d"]);
        record(&f.central, "d", "a", "d", "b").unwrap();
        crate::db::set_drive_disconnected(&f.central, "d").unwrap();
        assert_eq!(resolve(&f.central, "d", "a", at(&[("d", "b")])).unwrap(), None);
    }

    #[test]
    fn entries_are_kept_on_the_source_drive() {
        let f = Fixture::new(&["a", "b"]);
        record(&f.central, "a", "x.txt", "b", "y.txt").unwrap();
        let on_a: i64 = f
            .conn("a")
            .query_row("SELECT COUNT(*) FROM path_moves", [], |r| r.get(0))
            .unwrap();
        let on_b: i64 = f
            .conn("b")
            .query_row("SELECT COUNT(*) FROM path_moves", [], |r| r.get(0))
            .unwrap();
        assert_eq!(on_a, 1);
        assert_eq!(on_b, 0);
        let _ = &f.roots;
    }
}

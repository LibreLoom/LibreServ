//! Universal access model: one capability vocabulary for every shareable
//! subject. Members are Luna users holding capabilities on a subject; links
//! are "anyone with this URL" principals. Both ride the same two tables in
//! the central database (`access_members`, `access_links`).
//!
//! Capability bits are ordered by inclusion: FULL covers everything a member
//! can do. Granting is subset-only — a member can hand out any subset of the
//! capabilities they hold on that subject, nothing more.

use rusqlite::Connection;
use std::path::Path;

use crate::db;

/// Capabilities: bitfield. VIEW = open/read/download, UPLOAD = add files,
/// EDIT = rename/delete/move. FULL is everything. RESPOND is link-only:
/// it lets a guest answer a `.lunaform` without seeing the file or other
/// people's answers — never granted to members.
pub type Caps = i64;
pub const CAP_VIEW: Caps = 1;
pub const CAP_UPLOAD: Caps = 2;
pub const CAP_EDIT: Caps = 4;
pub const CAP_RESPOND: Caps = 8;
/// Manage sharing on a subtree: add/retune/remove members and mint or manage
/// guest links. Deliberately separate from content bits — "full" is full file
/// access, not silent subtree-admin powers. Granted only alongside a content
/// capability.
pub const CAP_SHARE: Caps = 16;
pub const CAP_ALL: Caps = CAP_VIEW | CAP_UPLOAD | CAP_EDIT;
/// Everything an admin holds.
pub const CAP_MANAGE: Caps = CAP_ALL | CAP_SHARE;

pub const KIND_PATH: &str = "path";
pub const KIND_ALBUM: &str = "album";

pub fn normalize_subject_kind(kind: &str) -> Option<&'static str> {
    match kind.trim().to_ascii_lowercase().as_str() {
        "path" | "file" | "folder" | "drive" => Some(KIND_PATH),
        "album" => Some(KIND_ALBUM),
        _ => None,
    }
}

/// Stable wire names for capability sets. "view+upload" is both bits;
/// "full" is all three. A trailing "+share" marks share-management rights —
/// "full+share" is what admins and subtree managers hold.
pub fn caps_to_str(caps: Caps) -> String {
    let base = match caps & !CAP_SHARE {
        CAP_ALL => "full",
        CAP_RESPOND => "respond",
        c if c == CAP_VIEW | CAP_UPLOAD => "view+upload",
        CAP_UPLOAD => "upload",
        0 => "none",
        _ => "view",
    };
    if caps & CAP_SHARE != 0 {
        format!("{base}+share")
    } else {
        base.to_string()
    }
}

pub fn caps_from_str(s: &str) -> Option<Caps> {
    let s = s.trim().to_ascii_lowercase();
    // Aliases that do not split cleanly on '+' must match before the part
    // loop — "full" is not a sum of parts.
    match s.as_str() {
        "read_write" | "write" => return Some(CAP_VIEW | CAP_UPLOAD),
        "full" | "edit" => return Some(CAP_ALL),
        "full+share" | "edit+share" => return Some(CAP_MANAGE),
        "respond" => return Some(CAP_RESPOND),
        "none" => return Some(0),
        _ => {}
    }
    let mut bits: Caps = 0;
    for part in s.split('+') {
        match part {
            "view" | "read" => bits |= CAP_VIEW,
            "upload" => bits |= CAP_UPLOAD,
            "share" => bits |= CAP_SHARE,
            "" => {}
            _ => return None,
        }
    }
    if bits != 0 { Some(bits) } else { None }
}

/// `mine` can grant `want` when want is a subset of mine.
pub fn caps_cover(mine: Caps, want: Caps) -> bool {
    mine & want == want
}

/// Strict superiority: `mine` properly contains `theirs` — equal caps are
/// peers, not superiors. A `view+share` member can manage a `view` row but
/// never another `view+share` row, so delegated authority can't retune or
/// kick at its own level. Owners and admins are intrinsically superior —
/// callers exempt them separately, before consulting this.
pub fn caps_strictly_cover(mine: Caps, theirs: Caps) -> bool {
    caps_cover(mine, theirs) && !caps_cover(theirs, mine)
}

/// A link stops working the moment `expires_at` passes.
pub fn link_expired(link: &db::AccessLinkRow) -> bool {
    link.expires_at.is_some_and(|e| db::now_unix() > e)
}

/// Which capability sets are valid for a subject. Upload alone is only
/// meaningful on a folder (drop box) or album (contribute-only); a single
/// file has nothing to "upload into". CAP_SHARE may ride any otherwise-valid
/// set but never stands alone — sharing without content rights is a no-op
/// grant.
pub fn caps_valid_for(caps: Caps, subject_kind: &str, is_file: bool) -> bool {
    let content = caps & !CAP_SHARE;
    match subject_kind {
        KIND_ALBUM => {
            content == CAP_VIEW || content == CAP_UPLOAD || content == CAP_VIEW | CAP_UPLOAD
        }
        _ if is_file => content == CAP_VIEW || content == CAP_ALL,
        _ => {
            content == CAP_VIEW
                || content == CAP_UPLOAD
                || content == CAP_VIEW | CAP_UPLOAD
                || content == CAP_ALL
        }
    }
}

/// Links accept the member matrix plus `respond` on `.lunaform` files —
/// but never CAP_SHARE: a guest URL has no identity to manage shares with.
pub fn caps_valid_for_link(caps: Caps, subject_kind: &str, is_file: bool, is_form: bool) -> bool {
    if caps & CAP_SHARE != 0 {
        return false;
    }
    if caps == CAP_RESPOND {
        return subject_kind == KIND_PATH && is_file && is_form;
    }
    caps_valid_for(caps, subject_kind, is_file)
}

/// Normalize a subject path: trim, strip slashes, collapse empties to "".
/// "" means the whole drive (every path is inside it). `\` is NOT a
/// separator — the filesystems Luna serves treat `a\b` as one name, so a
/// grant on `a/b` must never answer for it.
pub fn normalize_subject_path(raw: &str) -> String {
    let cleaned = raw.trim().trim_matches('/');
    if cleaned.is_empty() {
        return String::new();
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in cleaned.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        parts.push(part);
    }
    parts.join("/")
}

/// True when `parent` contains `child` ("" contains everything).
pub fn path_contains(parent: &str, child: &str) -> bool {
    if parent.is_empty() {
        return true;
    }
    if parent == child {
        return true;
    }
    child.starts_with(parent) && child.as_bytes().get(parent.len()) == Some(&b'/')
}

/// Insert a member row. Explicit grants on nested subjects survive a wider
/// grant — a member keeping different access on a child folder is a
/// deliberate exception, not a duplicate. Same-subject retunes happen in
/// the API layer (`add_member` updates the row it finds).
pub fn create_member(conn: &Connection, new: &db::AccessMemberRow) -> Result<(), String> {
    db::insert_access_member(conn, new).map_err(|e| e.to_string())
}

/// The path-subject rows a member holds, reduced to access roots: drop rows
/// fully covered by a wider row (parent path, at-least-equal caps).
pub fn member_access_roots(rows: Vec<db::AccessMemberRow>) -> Vec<db::AccessMemberRow> {
    let paths: Vec<&db::AccessMemberRow> = rows
        .iter()
        .filter(|r| r.subject_kind == KIND_PATH)
        .collect();
    let mut out: Vec<db::AccessMemberRow> = Vec::new();
    for row in rows.iter() {
        if row.subject_kind != KIND_PATH {
            out.push(row.clone());
            continue;
        }
        let covered = paths.iter().any(|other| {
            other.id != row.id
                && other.drive_id == row.drive_id
                && path_contains(&other.path, &row.path)
                && caps_cover(other.caps, row.caps)
        });
        if !covered {
            out.push(row.clone());
        }
    }
    out
}

/// The member's effective capabilities on a filesystem path: union of every
/// path row whose scope contains it. Album rows don't apply here.
#[cfg(test)]
pub fn member_caps_on_path(rows: &[db::AccessMemberRow], drive_id: &str, path: &str) -> Caps {
    let mut caps: Caps = 0;
    for row in rows {
        if row.subject_kind != KIND_PATH || row.drive_id != drive_id {
            continue;
        }
        if path_contains(&row.path, path) {
            caps |= row.caps;
        }
    }
    caps
}

/// The member's capabilities on one album.
pub fn member_caps_on_album(
    rows: &[db::AccessMemberRow],
    home_drive_id: &str,
    album_id: &str,
) -> Caps {
    let mut caps: Caps = 0;
    for row in rows {
        if row.subject_kind == KIND_ALBUM
            && row.drive_id == home_drive_id
            && row.album_id == album_id
        {
            caps |= row.caps;
        }
    }
    caps
}

/// Ids of albums (on `home_drive_id`) the member has any capabilities on.
pub fn member_album_ids(rows: &[db::AccessMemberRow], home_drive_id: &str) -> Vec<String> {
    let mut ids: Vec<String> = rows
        .iter()
        .filter(|r| r.subject_kind == KIND_ALBUM && r.drive_id == home_drive_id)
        .map(|r| r.album_id.clone())
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

/// Album members let a user view photos through the album even without a
/// filesystem grant — the album itself is the access. True when the user
/// holds view caps on an album that contains `(drive_id, path)` as an item,
/// or whose contribution folder holds it. The closure decides membership so
/// the caller can resolve each album's home drive (items may live on any
/// mounted drive).
pub fn path_visible_via_album<F>(
    conn: &Connection,
    user_id: &str,
    _drive_id: &str,
    _path: &str,
    album_contains: F,
) -> bool
where
    F: Fn(&str, &str) -> bool, // (home_drive_id, album_id) -> contains?
{
    let Ok(rows) = db::list_access_members_for_user(conn, user_id) else {
        return false;
    };
    for row in rows {
        if row.subject_kind != KIND_ALBUM || row.caps & CAP_VIEW == 0 {
            continue;
        }
        if album_contains(&row.drive_id, &row.album_id) {
            return true;
        }
    }
    false
}

/// Sanitize a subject path for storage; rejects `..` escapes and `\`
/// (not a separator anywhere Luna runs — a grant spelling it would never
/// match a canonical path anyway).
pub fn clean_subject_path(raw: &str) -> Option<String> {
    if raw.contains('\\') {
        return None;
    }
    let norm = normalize_subject_path(raw);
    if Path::new(&norm)
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return None;
    }
    Some(norm)
}

/// Path-subject tables sharing the same shape (id, subject_kind, drive_id,
/// path). Album rows live in the same tables but are never touched here —
/// subjects follow files, not albums.
const SUBJECT_TABLES: [&str; 2] = ["access_members", "access_links"];

/// One path-subject row captured before a move, to be retargeted by id
/// after the rename lands: `suffix` is what followed the source path in
/// the row ("" or "/rest"), so the new path is `new_path + suffix`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedSubjectMove {
    pub table: String,
    pub id: String,
    pub suffix: String,
}

/// Capture the path-subject rows a move of `stored_from` must retarget,
/// while the source still sits at `stored_from` under `root`. A row
/// matches when, in order: (i) its stored logical path (resolved by
/// identity, so kernel aliases count) is at or under the source's own
/// resolved stored path, with the suffix taken from that resolved
/// path; (ii) its normalized path is at or under `stored_from`
/// exactly, suffix as in [`repath_subjects_move_inner`]'s matching
/// today; (iii) for a grant whose full path does not resolve (its
/// entry is gone, so the leaf cannot prove ownership), its prefix at
/// the source's depth resolves by identity to the source itself --
/// this runs before any name-fold test, so a short-name prefix the
/// fold cannot equate still captures, with the suffix taken from
/// the path's own segments after `stored_from`'s segment count; or
/// (iv) on a case-insensitive drive, its path matches
/// `stored_from` segment by segment under the drive's name fold, with
/// the suffix taken from the path's own segments after
/// `stored_from`'s segment count -- and, for a grant whose entry is
/// gone, only when the grant's prefix at the source's depth resolves
/// to the source itself (or neither resolves), never when
/// it resolves to a distinct fold-equal folder that merely shares the
/// source's folded spelling. Steps (ii) to (iv) apply only
/// when the row's path does not resolve to a live entry: a row that
/// resolves live to an entry outside the source (a distinct entry
/// whose name merely folds to the source spelling) is rejected
/// outright, so moving one of two fold-equal entries can never
/// transfer the other's grants. Rows are deduplicated by (table, id).
pub fn capture_subjects_under(
    conn: &Connection,
    drive_id: &str,
    root: &Path,
    stored_from: &str,
) -> anyhow::Result<Vec<CapturedSubjectMove>> {
    let stored_from = normalize_subject_path(stored_from);
    if stored_from.is_empty() {
        return Ok(Vec::new());
    }
    let rules = crate::files::fsrules::rules_at(root);
    let stored_segments: Vec<&str> = stored_from.split('/').collect();
    // The source resolved by identity, once: a grant that resolves
    // live is compared against this stored spelling, not against the
    // caller's spelling of the source.
    let stored_resolved = crate::files::resolve_stored_logical(root, &stored_from);
    let fold_suffix = |candidate: &str| -> Option<String> {
        if !rules.case_insensitive {
            return None;
        }
        let segments: Vec<&str> = candidate.split('/').collect();
        let fold_matches = segments.len() >= stored_segments.len()
            && stored_segments
                .iter()
                .zip(&segments)
                .all(|(want, got)| rules.name_key(want) == rules.name_key(got));
        if !fold_matches {
            return None;
        }
        Some(if segments.len() == stored_segments.len() {
            String::new()
        } else {
            format!("/{}", segments[stored_segments.len()..].join("/"))
        })
    };
    let mut captured: Vec<CapturedSubjectMove> = Vec::new();
    let mut seen: std::collections::HashSet<(String, String)> = std::collections::HashSet::new();
    for table in SUBJECT_TABLES {
        let mut stmt = conn.prepare(&format!(
            "SELECT id, path FROM {table} WHERE subject_kind = ?1 AND drive_id = ?2"
        ))?;
        let rows = stmt
            .query_map(rusqlite::params![KIND_PATH, drive_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        for (id, raw_path) in rows {
            if !seen.insert((table.to_string(), id.clone())) {
                continue;
            }
            let path = normalize_subject_path(&raw_path);
            let resolved = crate::files::resolve_stored_logical(root, &path);
            let suffix = match &resolved {
                // A live entry is definitive: capture only when it
                // sits under the source, and reject it outright
                // otherwise. Falling through to the exact or fold
                // spelling match here would capture a distinct
                // fold-equal entry's grants for this move.
                Some(resolved) => {
                    if let Some(source) = &stored_resolved {
                        if !path_contains(source, resolved) {
                            continue;
                        }
                        resolved[source.len()..].to_string()
                    } else if path_contains(&stored_from, resolved) {
                        resolved[stored_from.len()..].to_string()
                    } else {
                        match fold_suffix(resolved) {
                            Some(suffix) => suffix,
                            None => continue,
                        }
                    }
                }
                None if path_contains(&stored_from, &path) => path[stored_from.len()..].to_string(),
                None => {
                    // The granted child is gone, so the full path does
                    // not resolve and the leaf cannot prove which folder
                    // the grant belonged to. Resolve the grant's prefix
                    // at the source's depth by identity first: a prefix
                    // that is the source itself captures here, before
                    // any fold test can skip it -- a short-name prefix
                    // the fold cannot equate with the stored long name
                    // would fail the fold below and strand the grant.
                    let segments: Vec<&str> = path.split('/').collect();
                    let identity_suffix = if segments.len() >= stored_segments.len() {
                        let prefix = segments[..stored_segments.len()].join("/");
                        let prefix_resolved = crate::files::resolve_stored_logical(root, &prefix)
                            .or_else(|| crate::files::actual_logical_rel(root, &prefix))
                            .or_else(|| {
                                crate::files::resolve_stored_logical_following(root, &prefix)
                            });
                        match (&stored_resolved, &prefix_resolved) {
                            (Some(source), Some(resolved)) if resolved == source => {
                                Some(if segments.len() == stored_segments.len() {
                                    String::new()
                                } else {
                                    format!("/{}", segments[stored_segments.len()..].join("/"))
                                })
                            }
                            _ => None,
                        }
                    } else {
                        None
                    };
                    if let Some(suffix) = identity_suffix {
                        suffix
                    } else {
                        match fold_suffix(&path) {
                            Some(suffix) => {
                                // Resolve the grant's prefix at the
                                // source's depth to its stored spelling
                                // (by identity, then by listing, then
                                // following links): only a prefix that
                                // is the source itself may ride the fold
                                // fallback. A prefix resolving to a
                                // distinct fold-equal folder (or, when
                                // the source resolves, to nothing at
                                // all) is a stale grant on that other
                                // folder, and capturing it here would
                                // attach it to a live child of the moved
                                // folder under the same folded suffix.
                                let segments: Vec<&str> = path.split('/').collect();
                                let prefix = segments[..stored_segments.len()].join("/");
                                let prefix_resolved =
                                    crate::files::resolve_stored_logical(root, &prefix)
                                        .or_else(|| crate::files::actual_logical_rel(root, &prefix))
                                        .or_else(|| {
                                            crate::files::resolve_stored_logical_following(
                                                root, &prefix,
                                            )
                                        });
                                let prefix_is_source = match (&stored_resolved, &prefix_resolved) {
                                    (Some(source), Some(resolved)) => resolved == source,
                                    (None, None) => true,
                                    (None, Some(resolved)) => fold_suffix(resolved).is_some(),
                                    (Some(_), None) => false,
                                };
                                if !prefix_is_source {
                                    continue;
                                }
                                suffix
                            }
                            None => continue,
                        }
                    }
                }
            };
            captured.push(CapturedSubjectMove {
                table: table.to_string(),
                id,
                suffix,
            });
        }
    }
    Ok(captured)
}

/// Retarget path-subject rows after a rename or move inside one drive: rows
/// on `old_path` and on anything under it keep their suffix beneath
/// `new_path`. An empty `old_path` means the whole drive — drive renames are
/// not path operations, so nothing moves. Returns the number of rows moved.
pub fn repath_subjects(
    conn: &Connection,
    drive_id: &str,
    old_path: &str,
    new_path: &str,
) -> anyhow::Result<usize> {
    repath_subjects_move(conn, drive_id, old_path, drive_id, new_path)
}

/// `repath_subjects` across drives — a cross-device move carries its shares
/// to `(new_drive, new_path)`.
pub fn repath_subjects_move(
    conn: &Connection,
    old_drive: &str,
    old_path: &str,
    new_drive: &str,
    new_path: &str,
) -> anyhow::Result<usize> {
    Ok(repath_subjects_move_inner(conn, old_drive, old_path, new_drive, new_path, false, None)?.0)
}

/// [`repath_subjects_move`] for a caller whose move runs inside an outer
/// savepoint that can still roll back after this returns (a WebDAV MOVE
/// inside its `dav_move_grants` savepoint): the backup rows are
/// retargeted inside that outer savepoint, but their on-disk manifests
/// are not written yet. Returns the grant rows moved together with the
/// backup ids whose manifests are owed; the caller passes those ids to
/// `crate::backup::drive_backup::finish_moved_manifests` only after the
/// outer savepoint commits, and drops them if it rolls back.
pub fn repath_subjects_move_deferring_manifests(
    conn: &Connection,
    old_drive: &str,
    old_path: &str,
    new_drive: &str,
    new_path: &str,
) -> anyhow::Result<(usize, Vec<String>)> {
    repath_subjects_move_inner(conn, old_drive, old_path, new_drive, new_path, true, None)
}

/// [`repath_subjects_move_deferring_manifests`] retargeting exactly the
/// rows in `captured` (see [`capture_subjects_under`], taken before the
/// rename) instead of matching grant paths against `old_path`: a grant
/// stored under another valid spelling of the source would miss the
/// path match but is in the capture. `old_path`/`new_path` still drive
/// the forwarding, recents and backup retargets as usual.
pub fn repath_subjects_move_deferring_manifests_captured(
    conn: &Connection,
    old_drive: &str,
    old_path: &str,
    new_drive: &str,
    new_path: &str,
    captured: &[CapturedSubjectMove],
) -> anyhow::Result<(usize, Vec<String>)> {
    repath_subjects_move_inner(
        conn,
        old_drive,
        old_path,
        new_drive,
        new_path,
        true,
        Some(captured),
    )
}

/// [`repath_subjects_move`] retargeting exactly the rows in `captured`
/// (see [`capture_subjects_under`], taken before the move commits)
/// instead of matching grant paths against the submitted source
/// spelling: a grant stored under the stored name would miss that
/// match when the source was named through a kernel alias.
/// `old_path`/`new_path` still drive the forwarding, recents and
/// backup retargets as usual, and backup manifests finish here as in
/// [`repath_subjects_move`].
pub fn repath_subjects_move_captured(
    conn: &Connection,
    old_drive: &str,
    old_path: &str,
    new_drive: &str,
    new_path: &str,
    captured: &[CapturedSubjectMove],
) -> anyhow::Result<usize> {
    Ok(repath_subjects_move_inner(
        conn,
        old_drive,
        old_path,
        new_drive,
        new_path,
        false,
        Some(captured),
    )?
    .0)
}

fn repath_subjects_move_inner(
    conn: &Connection,
    old_drive: &str,
    old_path: &str,
    new_drive: &str,
    new_path: &str,
    defer_manifests: bool,
    captured: Option<&[CapturedSubjectMove]>,
) -> anyhow::Result<(usize, Vec<String>)> {
    let old_path = normalize_subject_path(old_path);
    let new_path = normalize_subject_path(new_path);
    if old_path.is_empty() {
        return Ok((0, Vec::new()));
    }
    // Every Luna move and rename passes through here, so this is also where
    // in-app links get their forwarding address and recents update. The
    // whole retarget runs under one savepoint: a failure partway through
    // (a grant table refusing an update, say) must not leave the earlier
    // forwarding, recents or grant rows pointing at the destination while
    // the caller puts the file back at the source.
    conn.execute("SAVEPOINT repath_subjects_move", rusqlite::params![])?;
    let result = (|| -> anyhow::Result<usize> {
        crate::files::forwarding::record(conn, old_drive, &old_path, new_drive, &new_path)?;
        crate::files::recents::repath(conn, old_drive, &old_path, new_drive, &new_path)?;
        let mut moved = 0usize;
        if let Some(captured) = captured {
            // Exactly the captured rows move, each to `new_path` plus the
            // suffix captured beside the source spelling: a grant stored
            // under another valid spelling is in the capture even though
            // its path would not match `old_path` here.
            for cap in captured {
                let retargeted = format!("{new_path}{}", cap.suffix);
                moved += conn.execute(
                    &format!(
                        "UPDATE {} SET drive_id = ?1, path = ?2 WHERE id = ?3",
                        cap.table
                    ),
                    rusqlite::params![new_drive, retargeted, cap.id],
                )?;
            }
        } else {
            for table in SUBJECT_TABLES {
                let mut stmt = conn.prepare(&format!(
                    "SELECT id, path FROM {table} WHERE subject_kind = ?1 AND drive_id = ?2"
                ))?;
                let rows = stmt
                    .query_map(rusqlite::params![KIND_PATH, old_drive], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                drop(stmt);
                for (id, path) in rows {
                    // Rows are stored canonical, but an old or hand-edited row is
                    // compared normalized so one spelling can never drift out of
                    // a move's reach.
                    let path = normalize_subject_path(&path);
                    if !path_contains(&old_path, &path) {
                        continue;
                    }
                    let suffix = &path[old_path.len()..];
                    let retargeted = format!("{new_path}{suffix}");
                    conn.execute(
                        &format!("UPDATE {table} SET drive_id = ?1, path = ?2 WHERE id = ?3"),
                        rusqlite::params![new_drive, retargeted, id],
                    )?;
                    moved += 1;
                }
            }
        }
        Ok(moved)
    })();
    let moved = match result {
        Ok(moved) => {
            if let Err(e) = conn.execute(
                "RELEASE SAVEPOINT repath_subjects_move",
                rusqlite::params![],
            ) {
                let _ = conn.execute(
                    "ROLLBACK TO SAVEPOINT repath_subjects_move",
                    rusqlite::params![],
                );
                let _ = conn.execute(
                    "RELEASE SAVEPOINT repath_subjects_move",
                    rusqlite::params![],
                );
                return Err(e.into());
            }
            moved
        }
        Err(e) => {
            let _ = conn.execute(
                "ROLLBACK TO SAVEPOINT repath_subjects_move",
                rusqlite::params![],
            );
            let _ = conn.execute(
                "RELEASE SAVEPOINT repath_subjects_move",
                rusqlite::params![],
            );
            return Err(e);
        }
    };
    // Backups follow the folder too, whether or not any grant moved.
    // A caller deferring manifests gets the backup rows retargeted here
    // (inside any outer savepoint it opened, so a rollback there undoes
    // them with the grants) and finishes the on-disk manifests itself
    // once that savepoint commits; every other caller finishes now.
    if defer_manifests {
        // Checked: this caller runs inside an outer savepoint that can
        // still roll back after the disk move landed, so a retarget
        // error must reach it (the `?` below lands the failure inside
        // that savepoint's rollback) instead of committing half the
        // backup rows at the destination.
        let ids = crate::backup::drive_backup::on_moved_deferred_checked(
            conn, old_drive, &old_path, new_drive, &new_path,
        )?;
        Ok((moved, ids))
    } else {
        crate::backup::drive_backup::on_moved(conn, old_drive, &old_path, new_drive, &new_path);
        Ok((moved, Vec::new()))
    }
}

/// Revoke every path-subject grant at or under `path` — the subject went to
/// trash, so its shares die with it. Grants on parent folders stay; album
/// rows are never matched. Returns the number of rows deleted.
pub fn drop_subjects_under(conn: &Connection, drive_id: &str, path: &str) -> anyhow::Result<usize> {
    let path = normalize_subject_path(path);
    if path.is_empty() {
        return Ok(0);
    }
    let _ = crate::files::recents::drop_under(conn, drive_id, &path);
    let mut dropped = 0usize;
    for table in SUBJECT_TABLES {
        let mut stmt = conn.prepare(&format!(
            "SELECT id, path FROM {table} WHERE subject_kind = ?1 AND drive_id = ?2"
        ))?;
        let rows = stmt
            .query_map(rusqlite::params![KIND_PATH, drive_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        for (id, row_path) in rows {
            let row_path = normalize_subject_path(&row_path);
            if !path_contains(&path, &row_path) {
                continue;
            }
            conn.execute(
                &format!("DELETE FROM {table} WHERE id = ?1"),
                rusqlite::params![id],
            )?;
            dropped += 1;
        }
    }
    Ok(dropped)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caps_roundtrip() {
        for (s, c) in [
            ("view", CAP_VIEW),
            ("upload", CAP_UPLOAD),
            ("view+upload", CAP_VIEW | CAP_UPLOAD),
            ("full", CAP_ALL),
        ] {
            assert_eq!(caps_from_str(s), Some(c));
            assert_eq!(caps_from_str(&caps_to_str(c)), Some(c));
        }
        assert_eq!(caps_from_str("nonsense"), None);
    }

    #[test]
    fn covering() {
        assert!(caps_cover(CAP_ALL, CAP_VIEW));
        assert!(caps_cover(CAP_ALL, CAP_ALL));
        assert!(caps_cover(CAP_VIEW | CAP_UPLOAD, CAP_UPLOAD));
        assert!(!caps_cover(CAP_VIEW, CAP_UPLOAD));
        assert!(!caps_cover(CAP_VIEW | CAP_UPLOAD, CAP_ALL));
    }

    #[test]
    fn validity_matrix() {
        // files: no upload-only, no view+upload (upload alone meaningless)
        assert!(caps_valid_for(CAP_VIEW, KIND_PATH, true));
        assert!(caps_valid_for(CAP_ALL, KIND_PATH, true));
        assert!(!caps_valid_for(CAP_UPLOAD, KIND_PATH, true));
        assert!(!caps_valid_for(CAP_VIEW | CAP_UPLOAD, KIND_PATH, true));
        // folders/drives: everything
        for c in [CAP_VIEW, CAP_UPLOAD, CAP_VIEW | CAP_UPLOAD, CAP_ALL] {
            assert!(caps_valid_for(c, KIND_PATH, false));
        }
        // albums: no edit bit
        assert!(caps_valid_for(CAP_VIEW, KIND_ALBUM, false));
        assert!(caps_valid_for(CAP_UPLOAD, KIND_ALBUM, false));
        assert!(caps_valid_for(CAP_VIEW | CAP_UPLOAD, KIND_ALBUM, false));
        assert!(!caps_valid_for(CAP_ALL, KIND_ALBUM, false));
        assert!(!caps_valid_for(CAP_EDIT, KIND_ALBUM, false));
        assert!(!caps_valid_for(CAP_EDIT, KIND_PATH, false));
        assert!(!caps_valid_for(0, KIND_PATH, false));
    }

    #[test]
    fn paths() {
        assert_eq!(normalize_subject_path("/a//b/"), "a/b");
        assert_eq!(normalize_subject_path("a/./b"), "a/b");
        assert_eq!(normalize_subject_path(""), "");
        assert!(path_contains("", "anything"));
        assert!(path_contains("a", "a/b"));
        assert!(!path_contains("a", "ab"));
        assert_eq!(clean_subject_path("../escape"), None);
        assert_eq!(clean_subject_path("a/../b"), None);
    }

    #[test]
    fn a_backslash_is_a_name_not_a_separator() {
        // `\` must never collapse into `/` here: `a\b` is one file name on
        // the filesystems Luna serves, so a grant on `a/b` answers nothing
        // for it and nobody can mint a grant that would.
        assert_eq!(normalize_subject_path("a\\b"), "a\\b");
        assert!(!path_contains("a", "a\\b"));
        assert_eq!(clean_subject_path("a\\b"), None);
        assert_eq!(clean_subject_path("a\\b\\c"), None);
        // `//` and `.` still fold to the one canonical spelling.
        assert_eq!(clean_subject_path("a//b/./c").as_deref(), Some("a/b/c"));
    }

    #[test]
    fn alternate_spellings_drop_and_repath_canonical_rows() {
        // A non-canonical row (older data, hand edits) must still move and
        // revoke with the canonical spelling — compare normalized, or one
        // spelling could drift out of a move's reach.
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        create_member(&conn, &member("odd", "a//b", CAP_VIEW)).unwrap();
        repath_subjects(&conn, "d", "a", "z").unwrap();
        let rows = db::list_access_members_for_user(&conn, "u").unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].path, "z/b", "a//b row follows a's move");
        drop_subjects_under(&conn, "d", "z").unwrap();
        assert!(
            db::list_access_members_for_user(&conn, "u")
                .unwrap()
                .is_empty()
        );
    }

    fn member(id: &str, path: &str, caps: Caps) -> db::AccessMemberRow {
        db::AccessMemberRow {
            id: id.into(),
            subject_kind: KIND_PATH.into(),
            drive_id: "d".into(),
            path: path.into(),
            album_id: String::new(),
            user_id: "u".into(),
            caps,
            created_by: "a".into(),
        }
    }

    #[test]
    fn create_member_preserves_explicit_descendants() {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        create_member(&conn, &member("child", "a/b", CAP_ALL)).unwrap();
        create_member(&conn, &member("root", "a", CAP_ALL)).unwrap();
        let rows = db::list_access_members_for_user(&conn, "u").unwrap();
        assert_eq!(rows.len(), 2);

        // Narrowing the root grant leaves the explicit child untouched.
        db::update_access_member_caps(&conn, "root", CAP_VIEW).unwrap();
        let rows = db::list_access_members_for_user(&conn, "u").unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(member_caps_on_path(&rows, "d", "a/b"), CAP_ALL);

        // Removing the root leaves the child grant standing on its own.
        db::delete_access_member(&conn, "root").unwrap();
        let rows = db::list_access_members_for_user(&conn, "u").unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].path, "a/b");
        assert_eq!(member_caps_on_path(&rows, "d", "a/b"), CAP_ALL);
        assert_eq!(member_caps_on_path(&rows, "d", "a/c"), 0);
    }

    fn member_row(id: &str, drive: &str, path: &str) -> db::AccessMemberRow {
        db::AccessMemberRow {
            id: id.into(),
            subject_kind: KIND_PATH.into(),
            drive_id: drive.into(),
            path: path.into(),
            album_id: String::new(),
            user_id: "u".into(),
            caps: CAP_VIEW,
            created_by: "a".into(),
        }
    }

    fn link_row(id: &str, drive: &str, path: &str) -> db::AccessLinkRow {
        db::AccessLinkRow {
            id: id.into(),
            token_hash: format!("h-{id}"),
            token: String::new(),
            subject_kind: KIND_PATH.into(),
            drive_id: drive.into(),
            path: path.into(),
            album_id: String::new(),
            caps: CAP_VIEW,
            password_hash: String::new(),
            expires_at: None,
            created_by: "a".into(),
            created_at: 0,
        }
    }

    fn album_member(id: &str) -> db::AccessMemberRow {
        let mut row = member_row(id, "d", "");
        row.subject_kind = KIND_ALBUM.into();
        row.album_id = "alb1".into();
        row
    }

    fn album_link(id: &str) -> db::AccessLinkRow {
        let mut row = link_row(id, "d", "");
        row.subject_kind = KIND_ALBUM.into();
        row.album_id = "alb1".into();
        row
    }

    #[test]
    fn repath_moves_member_and_link_rows_with_the_subject() {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        db::insert_access_member(&conn, &member_row("m1", "d", "family")).unwrap();
        db::insert_access_member(&conn, &member_row("m2", "d", "family/kids")).unwrap();
        db::insert_access_link(&conn, &link_row("l1", "d", "family/kids")).unwrap();
        db::insert_access_member(&conn, &member_row("m3", "d", "family2")).unwrap();
        db::insert_access_member(&conn, &member_row("m4", "d", "")).unwrap();
        db::insert_access_member(&conn, &album_member("am")).unwrap();
        db::insert_access_link(&conn, &album_link("al")).unwrap();

        let moved = repath_subjects(&conn, "d", "family", "kin").unwrap();
        assert_eq!(moved, 3);

        let paths = |id: &str| db::get_access_member(&conn, id).unwrap().unwrap().path;
        assert_eq!(paths("m1"), "kin");
        assert_eq!(paths("m2"), "kin/kids");
        // Prefix lookalikes and wider grants are untouched.
        assert_eq!(paths("m3"), "family2");
        assert_eq!(paths("m4"), "");
        let link = db::get_access_link(&conn, "l1").unwrap().unwrap();
        assert_eq!(link.path, "kin/kids");
        // Album rows never move.
        let alb_m = db::get_access_member(&conn, "am").unwrap().unwrap();
        assert_eq!(alb_m.subject_kind, KIND_ALBUM);
        let alb_l = db::get_access_link(&conn, "al").unwrap().unwrap();
        assert_eq!(alb_l.subject_kind, KIND_ALBUM);
    }

    #[test]
    fn repath_move_retargets_across_drives() {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        db::insert_access_member(&conn, &member_row("m1", "a", "docs")).unwrap();
        db::insert_access_link(&conn, &link_row("l1", "a", "docs/plan.drawio")).unwrap();

        let moved = repath_subjects_move(&conn, "a", "docs", "b", "inbox/docs").unwrap();
        assert_eq!(moved, 2);
        let m = db::get_access_member(&conn, "m1").unwrap().unwrap();
        assert_eq!((m.drive_id.as_str(), m.path.as_str()), ("b", "inbox/docs"));
        let l = db::get_access_link(&conn, "l1").unwrap().unwrap();
        assert_eq!(
            (l.drive_id.as_str(), l.path.as_str()),
            ("b", "inbox/docs/plan.drawio")
        );

        // A whole-drive subject isn't a path op — nothing moves.
        assert_eq!(repath_subjects_move(&conn, "a", "", "b", "x").unwrap(), 0);
    }

    /// A failure partway through the retarget rolls the whole savepoint
    /// back: the forwarding entry, the recent row and the member grant
    /// that already moved must still point at the source when the link
    /// update refuses, or a caller restoring the file there would leave
    /// shares pointing at a destination that no longer holds it.
    #[test]
    fn a_failed_repath_rolls_back_forwarding_recents_and_earlier_grants() {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        db::insert_access_member(&conn, &member_row("m1", "d", "family")).unwrap();
        db::insert_access_link(&conn, &link_row("l1", "d", "family/kids")).unwrap();
        conn.execute(
            "INSERT INTO user_recents (user_id, drive_id, path, kind, accessed_at) \
             VALUES ('u', 'd', 'family/kids', 'folder', 7)",
            rusqlite::params![],
        )
        .unwrap();
        // Members update before links in the retarget, so refusing the
        // link update fails the repath after the earlier rows moved.
        conn.execute(
            "CREATE TRIGGER fail_link_repath BEFORE UPDATE ON access_links \
             BEGIN SELECT RAISE(ABORT, 'forced link failure'); END",
            rusqlite::params![],
        )
        .unwrap();

        let result = repath_subjects(&conn, "d", "family", "kin");
        assert!(result.is_err(), "the refused link update fails the repath");

        let member = db::get_access_member(&conn, "m1").unwrap().unwrap();
        assert_eq!(
            member.path, "family",
            "the earlier grant stayed at the source"
        );
        let link = db::get_access_link(&conn, "l1").unwrap().unwrap();
        assert_eq!(link.path, "family/kids");
        let forwards: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM path_moves WHERE drive_id = 'd' AND old_path = 'family'",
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
                .prepare("SELECT path FROM user_recents WHERE drive_id = 'd' ORDER BY path")
                .unwrap();
            let rows = stmt
                .query_map(rusqlite::params![], |r| r.get::<_, String>(0))
                .unwrap();
            rows.collect::<Result<Vec<_>, _>>().unwrap()
        };
        assert_eq!(recents, vec!["family/kids".to_string()]);
    }

    #[test]
    fn captured_subjects_follow_a_grant_stored_under_the_caller_spelling() {
        // A grant created with the caller's capitals (`docs/...`) for an
        // entry stored as `Docs/...` must still be captured by a move
        // retargeted from the stored spelling, and must land under the
        // destination plus its own suffix.
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("Docs")).unwrap();
        std::fs::write(dir.path().join("Docs/report.txt"), b"r").unwrap();
        crate::files::fsrules::force_rules_for_tests(
            dir.path(),
            crate::files::fsrules::FsRules {
                reserved_chars: true,
                case_insensitive: true,
                max_file: None,
            },
        );
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        db::insert_access_member(&conn, &member_row("m1", "d", "docs/report.txt")).unwrap();
        db::insert_access_member(&conn, &member_row("m2", "d", "other/report.txt")).unwrap();
        db::insert_access_link(&conn, &link_row("l1", "d", "docs/report.txt")).unwrap();

        let captured = capture_subjects_under(&conn, "d", dir.path(), "Docs").unwrap();
        assert_eq!(captured.len(), 2, "{captured:?}");
        assert!(
            captured
                .iter()
                .any(|c| c.id == "m1" && c.suffix == "/report.txt"),
            "{captured:?}"
        );

        let (moved, _) = repath_subjects_move_deferring_manifests_captured(
            &conn, "d", "Docs", "d", "Moved", &captured,
        )
        .unwrap();
        assert_eq!(moved, 2);
        let m1 = db::get_access_member(&conn, "m1").unwrap().unwrap();
        assert_eq!(m1.path, "Moved/report.txt");
        let l1 = db::get_access_link(&conn, "l1").unwrap().unwrap();
        assert_eq!(l1.path, "Moved/report.txt");
        let m2 = db::get_access_member(&conn, "m2").unwrap().unwrap();
        assert_eq!(m2.path, "other/report.txt", "an unrelated grant stays put");
    }

    #[test]
    fn captured_subjects_reject_a_live_fold_twin() {
        // Two distinct live entries whose names fold together:
        // moving the stored one must not capture the other entry's
        // grants through the fold fallback.
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("Docs")).unwrap();
        std::fs::write(dir.path().join("Docs/report.txt"), b"r").unwrap();
        // On a case-insensitive host the second folder is the first
        // folder under another spelling, so there is no twin to test.
        std::fs::create_dir_all(dir.path().join("docs")).unwrap();
        let docs_canon = std::fs::canonicalize(dir.path().join("docs")).unwrap();
        let upper_canon = std::fs::canonicalize(dir.path().join("Docs")).unwrap();
        if docs_canon == upper_canon {
            return;
        }
        std::fs::write(dir.path().join("docs/report.txt"), b"other").unwrap();
        crate::files::fsrules::force_rules_for_tests(
            dir.path(),
            crate::files::fsrules::FsRules {
                reserved_chars: true,
                case_insensitive: true,
                max_file: None,
            },
        );
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        db::insert_access_member(&conn, &member_row("m1", "d", "Docs/report.txt")).unwrap();
        db::insert_access_member(&conn, &member_row("m2", "d", "docs/report.txt")).unwrap();
        db::insert_access_link(&conn, &link_row("l1", "d", "docs/report.txt")).unwrap();
        db::insert_access_link(&conn, &link_row("l2", "d", "Docs/report.txt")).unwrap();

        let captured = capture_subjects_under(&conn, "d", dir.path(), "Docs").unwrap();
        assert_eq!(captured.len(), 2, "{captured:?}");
        assert!(
            captured
                .iter()
                .any(|c| c.id == "m1" && c.suffix == "/report.txt"),
            "{captured:?}"
        );
        assert!(
            captured
                .iter()
                .any(|c| c.id == "l2" && c.suffix == "/report.txt"),
            "{captured:?}"
        );
        assert!(
            captured.iter().all(|c| c.id != "m2" && c.id != "l1"),
            "the live fold twin's grants stay put: {captured:?}"
        );
    }

    #[test]
    fn captured_subjects_reject_a_stale_grant_on_a_fold_twin_parent() {
        // The granted child is gone but its parent folder still
        // exists: a distinct folder whose name folds to the source's
        // spelling. The fold fallback must not capture that stale
        // grant for a move of the source, or it would attach to the
        // source's live child under the same folded suffix
        // (`Docs/live.txt` here) when the folder moves.
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("Docs")).unwrap();
        std::fs::write(dir.path().join("Docs/live.txt"), b"live").unwrap();
        // On a case-insensitive host the second folder is the first
        // folder under another spelling, so there is no twin to test.
        std::fs::create_dir_all(dir.path().join("docs")).unwrap();
        let docs_canon = std::fs::canonicalize(dir.path().join("docs")).unwrap();
        let upper_canon = std::fs::canonicalize(dir.path().join("Docs")).unwrap();
        if docs_canon == upper_canon {
            return;
        }
        std::fs::write(dir.path().join("docs/other.txt"), b"other").unwrap();
        crate::files::fsrules::force_rules_for_tests(
            dir.path(),
            crate::files::fsrules::FsRules {
                reserved_chars: true,
                case_insensitive: true,
                max_file: None,
            },
        );
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        // Live grant on the source itself.
        db::insert_access_member(&conn, &member_row("m-live", "d", "Docs/live.txt")).unwrap();
        // Stale grant: `docs/live.txt` is gone (only its parent twin
        // folder remains), while the source has a live `live.txt`.
        db::insert_access_member(&conn, &member_row("m-stale-twin", "d", "docs/live.txt")).unwrap();
        db::insert_access_link(&conn, &link_row("l-stale-twin", "d", "docs/gone.txt")).unwrap();
        // Stale grant under the source's own spelling still follows.
        db::insert_access_member(&conn, &member_row("m-stale-source", "d", "Docs/gone.txt"))
            .unwrap();
        db::insert_access_member(&conn, &member_row("m-unrelated", "d", "other/live.txt")).unwrap();

        let captured = capture_subjects_under(&conn, "d", dir.path(), "Docs").unwrap();
        let mut ids: Vec<&str> = captured.iter().map(|c| c.id.as_str()).collect();
        ids.sort_unstable();
        assert_eq!(ids, vec!["m-live", "m-stale-source"], "{captured:?}");
        assert!(
            captured
                .iter()
                .any(|c| c.id == "m-live" && c.suffix == "/live.txt"),
            "{captured:?}"
        );
        assert!(
            captured
                .iter()
                .any(|c| c.id == "m-stale-source" && c.suffix == "/gone.txt"),
            "{captured:?}"
        );
    }

    #[test]
    fn captured_subjects_take_a_stale_grant_under_a_short_name_prefix() {
        // A stale descendant grant stored under a VFAT short-name
        // prefix: the granted child is gone, so the full path cannot
        // resolve, and the short-name parent does not fold-equal the
        // stored long folder name. The prefix must resolve by
        // identity to the moved folder before any fold test, or the
        // grant is skipped and stays live at the vacated path. The
        // symlink stands in for the short name on this host -- the
        // kernel resolves the alias spelling to the one folder --
        // and the VFAT rules mark the spelling an alias. A second
        // alias pointing at a different folder must not capture.
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("longfoldername")).unwrap();
        std::fs::write(dir.path().join("longfoldername/live.txt"), b"live").unwrap();
        std::fs::create_dir_all(dir.path().join("otherfolder")).unwrap();
        std::os::unix::fs::symlink(
            dir.path().join("longfoldername"),
            dir.path().join("LONGFO~1"),
        )
        .unwrap();
        std::os::unix::fs::symlink(dir.path().join("otherfolder"), dir.path().join("OTHER~1"))
            .unwrap();
        crate::files::fsrules::force_rules_for_tests(
            dir.path(),
            crate::files::fsrules::FsRules::for_fs("vfat"),
        );
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        db::insert_access_member(&conn, &member_row("m-live", "d", "longfoldername/live.txt"))
            .unwrap();
        db::insert_access_member(&conn, &member_row("m-stale", "d", "LONGFO~1/gone.txt")).unwrap();
        db::insert_access_link(&conn, &link_row("l-stale", "d", "LONGFO~1/gone.txt")).unwrap();
        db::insert_access_member(&conn, &member_row("m-other-alias", "d", "OTHER~1/gone.txt"))
            .unwrap();
        db::insert_access_member(
            &conn,
            &member_row("m-unrelated", "d", "otherfolder/gone.txt"),
        )
        .unwrap();

        let captured = capture_subjects_under(&conn, "d", dir.path(), "longfoldername").unwrap();
        let mut ids: Vec<&str> = captured.iter().map(|c| c.id.as_str()).collect();
        ids.sort_unstable();
        assert_eq!(ids, vec!["l-stale", "m-live", "m-stale"], "{captured:?}");
        assert!(
            captured
                .iter()
                .any(|c| c.id == "m-stale" && c.suffix == "/gone.txt"),
            "{captured:?}"
        );
        assert!(
            captured
                .iter()
                .any(|c| c.id == "l-stale" && c.suffix == "/gone.txt"),
            "{captured:?}"
        );

        let (moved, _) = repath_subjects_move_deferring_manifests_captured(
            &conn,
            "d",
            "longfoldername",
            "d",
            "movedfolder",
            &captured,
        )
        .unwrap();
        assert_eq!(moved, 3);
        let m_stale = db::get_access_member(&conn, "m-stale").unwrap().unwrap();
        assert_eq!(m_stale.path, "movedfolder/gone.txt");
        let l_stale = db::get_access_link(&conn, "l-stale").unwrap().unwrap();
        assert_eq!(l_stale.path, "movedfolder/gone.txt");
        let m_other = db::get_access_member(&conn, "m-other-alias")
            .unwrap()
            .unwrap();
        assert_eq!(
            m_other.path, "OTHER~1/gone.txt",
            "an alias to a different folder stays put"
        );
    }

    #[test]
    fn drop_subjects_under_revokes_only_the_trashed_tree() {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        db::insert_access_member(&conn, &member_row("m1", "d", "family/kids")).unwrap();
        db::insert_access_member(&conn, &member_row("m2", "d", "family")).unwrap();
        db::insert_access_link(&conn, &link_row("l1", "d", "family/kids")).unwrap();
        db::insert_access_member(&conn, &album_member("am")).unwrap();
        db::insert_access_link(&conn, &album_link("al")).unwrap();

        // Trashing the child drops its rows; the parent's stays.
        let dropped = drop_subjects_under(&conn, "d", "family/kids").unwrap();
        assert_eq!(dropped, 2);
        assert!(db::get_access_member(&conn, "m1").unwrap().is_none());
        assert!(db::get_access_link(&conn, "l1").unwrap().is_none());
        assert!(db::get_access_member(&conn, "m2").unwrap().is_some());
        assert!(db::get_access_member(&conn, "am").unwrap().is_some());
        assert!(db::get_access_link(&conn, "al").unwrap().is_some());
    }
}

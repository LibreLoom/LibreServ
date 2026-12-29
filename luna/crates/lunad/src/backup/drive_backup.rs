//! Drive backups: one protected folder or drive copied onto another drive
//! (plan §2-§4). Storage lives in [`super::drive_store`], what gets copied in
//! [`super::scope`], who may see it in [`super::access_list`].

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rusqlite::Connection;

use super::{access_list, albums_export, drive_store, scope, status};
use crate::db::{self, ProtectionRow};
use crate::drives::drive_db;
use crate::drives::layout::Layout;
use crate::files;

mod ops;
pub use ops::{
    PAUSED_REASON, delete, on_grants_changed, on_moved, on_private_owner_changed,
    rebuild_for_drive, rebuild_from_manifests, resume, state, visible_to,
};

/// A test hook that runs once, against the database, at a fixed point in a run.
#[cfg(test)]
type BeforeHook = Box<dyn FnOnce(&crate::Db)>;

/// What one run did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunOutcome {
    pub copied: u64,
    pub unchanged: u64,
    pub removed: u64,
    /// Files that couldn't go onto the target as they are (case clash on
    /// exFAT/FAT, too large for FAT), named in plain words.
    pub notes: Vec<String>,
    /// Why this run did not complete a good copy, in plain words. None when
    /// the copy finished.
    pub problem: Option<String>,
}

/// An outcome for a run that copied nothing, with the reason in plain words.
fn problem_outcome(message: &str) -> RunOutcome {
    RunOutcome {
        problem: Some(message.to_string()),
        ..RunOutcome::default()
    }
}

/// Why a create request was refused, in words a person can act on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refused(pub String);

/// Display name of a user for a refusal message, falling back to the id.
fn owner_name(conn: &Connection, user_id: &str) -> String {
    match db::get_user(conn, user_id) {
        Ok(Some(u)) if !u.display_name.is_empty() => u.display_name,
        Ok(Some(u)) => u.username,
        _ => user_id.to_string(),
    }
}

/// The private owner a manifest records for `row`; None for a shared folder.
fn owner_of(row: &ProtectionRow) -> Option<String> {
    (!row.private_owner.is_empty()).then(|| row.private_owner.clone())
}

/// Start a drive backup of `source_path` on `source_drive` onto
/// `target_drive` for `user`. Permission rules (plan §2): Read on the source,
/// Write on the target drive, Admin for a whole drive; a private item or a
/// folder inside one is the owner's to back up, never onto its own drive. One
/// backup per object per destination: an existing one is returned as is.
pub fn create(
    conn: &Connection,
    user: &crate::auth::CurrentUser,
    source_drive: &str,
    source_path: &str,
    target_drive: &str,
) -> Result<ProtectionRow, Refused> {
    use crate::access::{CAP_EDIT, CAP_VIEW};

    let refuse = |msg: String| Refused(msg);
    let db_refused = || Refused("Luna couldn't save this backup. Try again.".to_string());
    let norm = crate::access::normalize_subject_path(source_path);

    if norm.is_empty() && user.role != "admin" {
        return Err(refuse("Only an Admin can back up a whole drive.".into()));
    }
    for drive in [source_drive, target_drive] {
        if drive_is_locked_now(conn, drive) && crate::auth::has_drive_access(user, conn, drive) {
            return Err(refuse(not_ready(conn, drive)));
        }
    }
    if !crate::auth::has_cap(user, conn, source_drive, &norm, CAP_VIEW) {
        return Err(refuse(
            "You need Read access to this folder to back it up.".into(),
        ));
    }
    if !crate::auth::has_cap(user, conn, target_drive, "", CAP_EDIT) {
        return Err(refuse(
            "You need Write access to the backup drive to back up to it.".into(),
        ));
    }
    if source_drive == target_drive {
        return Err(refuse(
            "A backup has to go on a different drive from the folder it copies.".into(),
        ));
    }
    // A private item, or a folder inside one, is backed up by its owner only. A folder
    // inside one is a private backup of its own, with the item's access list.
    let source_kind = access_list::private_source(conn, source_drive, &norm);
    let private_owner = match &source_kind {
        access_list::PrivateSource::Shared => None,
        access_list::PrivateSource::PrivateTrash => {
            return Err(refuse("Items in the trash can't be backed up.".into()));
        }
        other => {
            let owner = other.owner().unwrap_or_default();
            if owner != user.id {
                return Err(refuse(format!(
                    "Only {} can back up this item.",
                    owner_name(conn, owner)
                )));
            }
            Some(owner.to_string())
        }
    };

    let source_label = drive_label(conn, source_drive);
    let folder = folder_name(&norm, &source_label);
    if files::drive_root(conn, source_drive).is_err() {
        return Err(refuse(not_ready(conn, source_drive)));
    }
    let meta = match files::resolve_any(conn, source_drive, &norm) {
        Ok((_, meta)) => meta,
        Err(_) => {
            return Err(refuse(format!(
                "Luna can't find \"{folder}\" on {source_label}."
            )));
        }
    };
    if !meta.is_dir() {
        return Err(refuse(
            "Only folders and whole drives can be backed up.".into(),
        ));
    }
    match connected(conn, target_drive) {
        Some(_) => {}
        None => return Err(refuse(not_ready(conn, target_drive))),
    }
    // An encrypted drive's files must not land in the clear on a plain one.
    if let Some(message) = refuse_plaintext_backup(conn, source_drive, target_drive) {
        return Err(refuse(message));
    }

    if let Some(existing) = db::find_protection(
        conn,
        db::PROTECTION_DRIVE,
        source_drive,
        &norm,
        target_drive,
    )
    .map_err(|_| db_refused())?
    {
        // The folder exists (checked above), so a backup that was waiting on
        // it runs again.
        if existing.state == db::PROTECTION_SOURCE_GONE {
            db::set_protection_state(conn, &existing.id, db::PROTECTION_ACTIVE, "")
                .map_err(|_| db_refused())?;
            return db::get_protection(conn, &existing.id)
                .ok()
                .flatten()
                .ok_or_else(db_refused);
        }
        return Ok(existing);
    }

    // A backup of a parent folder already holds this folder.
    let probe = db::ProtectionRow::probe(
        db::PROTECTION_DRIVE,
        source_drive,
        &norm,
        target_drive,
        private_owner.as_deref().unwrap_or_default(),
    );
    if let Some((_, message)) = covered_by(conn, &probe) {
        return Err(refuse(message));
    }

    let access = match &private_owner {
        Some(owner) => {
            let item = match &source_kind {
                access_list::PrivateSource::Inside { item, .. } => item.as_str(),
                _ => norm.as_str(),
            };
            access_list::for_private(conn, source_drive, item, owner)
        }
        None => access_list::for_source(conn, source_drive, &norm),
    }
    .map_err(|_| db_refused())?;
    let access_json = serde_json::to_string(&access).map_err(|_| db_refused())?;
    let id = uuid::Uuid::new_v4().to_string();
    db::insert_protection(
        conn,
        &db::NewProtection {
            id: &id,
            kind: db::PROTECTION_DRIVE,
            source_drive,
            source_path: &norm,
            target_drive,
            private_owner: private_owner.as_deref().unwrap_or(""),
            created_by: &user.id,
            created_at: db::now_unix(),
        },
    )
    .map_err(|_| db_refused())?;
    db::set_protection_access(conn, &id, &access_json).map_err(|_| db_refused())?;
    db::get_protection(conn, &id)
        .ok()
        .flatten()
        .ok_or_else(db_refused)
}

/// Run one drive backup now. Records the result on the row (ok / error /
/// stopped / source gone) and returns what happened.
pub fn run(db: &crate::Db, id: &str, now: i64) -> anyhow::Result<RunOutcome> {
    run_timed(db, id, now, false)
}

/// Like [`run`], but applies deletions even when most of the source seems
/// gone (the person pressed "Run anyway" after the mass-delete guard).
pub fn run_allowing_mass_delete(db: &crate::Db, id: &str, now: i64) -> anyhow::Result<RunOutcome> {
    run_timed(db, id, now, true)
}

/// [`run_inner`] with a perf timer (D8) around it.
fn run_timed(
    db: &crate::Db,
    id: &str,
    now: i64,
    allow_mass_delete: bool,
) -> anyhow::Result<RunOutcome> {
    let mut perf = crate::perf::Timer::new("D8", "backup.drive");
    let out = run_inner(db, id, now, allow_mass_delete);
    if perf.active() {
        match &out {
            Ok(o) => {
                perf.field("copied", o.copied);
                perf.field("unchanged", o.unchanged);
                perf.field("removed", o.removed);
                perf.field("problem", o.problem.is_some());
            }
            Err(_) => perf.field("error", true),
        }
    }
    out
}

/// Run every active drive backup. True when any backup's state changed (so
/// the health cache must be refreshed).
pub fn run_all(db: &crate::Db, now: i64) -> bool {
    let rows = match with_conn(db, db::list_protections) {
        Ok(rows) => rows,
        Err(e) => {
            tracing::warn!(error = %e, "could not list drive backups");
            return false;
        }
    };
    let mut changed = false;
    for row in rows.iter().filter(|r| {
        r.kind == db::PROTECTION_DRIVE
            && matches!(
                r.state.as_str(),
                db::PROTECTION_ACTIVE | db::PROTECTION_SOURCE_GONE
            )
    }) {
        let before = (row.state.clone(), backup_state(row, now));
        if let Err(e) = run(db, &row.id, now) {
            tracing::warn!(error = %e, id = %row.id, "drive backup run failed");
        }
        let after = match with_conn(db, |c| db::get_protection(c, &row.id)) {
            Ok(Some(after)) => after,
            _ => continue,
        };
        if after.state != before.0 || backup_state(&after, now) != before.1 {
            changed = true;
        }
    }
    changed
}

/// Holds a backup's place among the backups being copied right now. Two runs of
/// one backup at once (the schedule and "Back up now") would both move files into
/// `versions/`. The set lives in the [`crate::Db`], so databases never share it.
/// A run holds a slot while it copies; a restore, delete, cloud run or key move
/// holds one so nothing else touches the backup meanwhile. Always taken before the
/// cloud run lock (`cloud::run::RunSlot`), and only ever tried, never waited on.
pub struct RunSlot {
    holds: Arc<Mutex<HashSet<String>>>,
    id: String,
}

impl RunSlot {
    fn take(db: &crate::Db, id: &str) -> Option<Self> {
        let holds = db.backup_holds();
        let mut running = holds.lock().unwrap_or_else(|p| p.into_inner());
        running.insert(id.to_string()).then(|| Self {
            holds: Arc::clone(holds),
            id: id.to_string(),
        })
    }
}

/// Holds the backup's slot, or returns `None` when a run or another holder
/// already has it. While the slot is held, [`run`] refuses and
/// [`is_running`] reports true.
pub fn try_hold(db: &crate::Db, id: &str) -> Option<RunSlot> {
    RunSlot::take(db, id)
}

impl Drop for RunSlot {
    fn drop(&mut self) {
        self.holds
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.id);
    }
}

/// Is this backup being copied right now, or held by a restore, delete or key move?
pub fn is_running(db: &crate::Db, id: &str) -> bool {
    db.backup_holds()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .contains(id)
}

fn run_inner(
    db: &crate::Db,
    id: &str,
    now: i64,
    allow_mass_delete: bool,
) -> anyhow::Result<RunOutcome> {
    // Already running: that run records its own result.
    let Some(_slot) = RunSlot::take(db, id) else {
        return Ok(problem_outcome(
            "This backup is already running. Its status updates when it finishes.",
        ));
    };
    let Some(row) = with_conn(db, |c| db::get_protection(c, id))? else {
        return Ok(problem_outcome("This backup no longer exists."));
    };
    if row.kind != db::PROTECTION_DRIVE {
        return Ok(problem_outcome("This isn't a folder backup."));
    }
    // A stopped backup stays stopped until its folder is set up again. Only
    // a backup whose folder was gone may run again (step 4 revives it).
    if !matches!(
        row.state.as_str(),
        db::PROTECTION_ACTIVE | db::PROTECTION_SOURCE_GONE
    ) {
        let reason = if row.stop_reason.is_empty() {
            "This backup is stopped."
        } else {
            row.stop_reason.as_str()
        };
        return Ok(problem_outcome(reason));
    }
    // A backup of a parent folder already holds these files. This one starts again on its
    // own if that parent backup stops or goes away.
    if let Some((_, message)) = with_conn(db, |c| covered_by(c, &row)) {
        return Ok(problem_outcome(&message));
    }

    // Step 2a: the pairing still has to be safe. Checked on every run, not
    // only at create, because either drive can be reformatted afterwards:
    // encrypting the source or decrypting the target would otherwise turn an
    // allowed backup into one that writes the source's files in the clear.
    if let Some(message) = with_conn(db, |c| {
        refuse_plaintext_backup(c, &row.source_drive, &row.target_drive)
    }) {
        // Hard: retrying changes nothing, a person has to encrypt the target
        // or pick a different one.
        return fail(db, id, &message, true, now);
    }

    // Step 2: the backup drive must be connected (and unlocked).
    let Some(target) = with_conn(db, |c| connected(c, &row.target_drive)) else {
        let waiting = with_conn(db, |c| waiting_for(c, &row.target_drive));
        return fail(db, id, &waiting, false, now);
    };

    // Step 3a: a source drive Luna has forgotten (removed from Luna, or one that
    // only ever existed on another Luna) will not come back: the original is gone,
    // not waiting. The copies stay.
    if with_conn(db, |c| db::get_drive(c, &row.source_drive))?.is_none() {
        return source_gone(db, &row, &target, now, db::DRIVE_FORGOTTEN_REASON);
    }
    // Step 3: the source drive must be connected. Its folder can't be read,
    // so the deleted-files clock freezes until it is back.
    let Some(source) = with_conn(db, |c| connected(c, &row.source_drive)) else {
        pause_clock(&target, id, now);
        let waiting = with_conn(db, |c| waiting_for(c, &row.source_drive));
        return fail(db, id, &waiting, false, now);
    };

    // Step 4: the folder itself must still be there.
    let folder = folder_name(&row.source_path, &source.label);
    let abs = match with_conn(db, |c| {
        files::resolve_any(c, &row.source_drive, &row.source_path)
    }) {
        Ok((abs, _)) => abs,
        Err(e) if is_not_found(&e) => {
            return source_gone(db, &row, &target, now, FOLDER_GONE_REASON);
        }
        Err(_) => {
            pause_clock(&target, id, now);
            return fail(
                db,
                id,
                &format!("Luna couldn't read {folder} on {}.", source.label),
                false,
                now,
            );
        }
    };
    // The folder is back (restored from the trash, say): a backup that was
    // waiting on it runs again.
    if row.state == db::PROTECTION_SOURCE_GONE {
        with_conn(db, |c| {
            db::set_protection_state(c, id, db::PROTECTION_ACTIVE, "")
        })?;
    }

    // Step 5: the folder moved somewhere a backup can't follow.
    if let Some(reason) = with_conn(db, |c| ops::stop_reason(c, &row)) {
        with_conn(db, |c| {
            db::set_protection_state(c, id, db::PROTECTION_STOPPED, reason)
        })?;
        return Ok(problem_outcome(reason));
    }

    // Step 5b: the person this backup belongs to must still be allowed to read
    // the folder. Checked on every run, because a row rebuilt from a drive's
    // manifest never went through `create`.
    if let Some(message) = with_conn(db, |c| unreadable_source(c, &row, &folder, &source.label)) {
        // Hard: retrying changes nothing until someone gives the folder back.
        return fail(db, id, &message, true, now);
    }

    // Step 6: read the folder. Walking it is the first step that can fail
    // because of the source, so a failure here also freezes the clock.
    let walked = match scope::walk(&abs) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => {
            return source_gone(db, &row, &target, now, FOLDER_GONE_REASON);
        }
        Err(_) => {
            pause_clock(&target, id, now);
            return fail(
                db,
                id,
                &format!("Luna couldn't read {folder} on {}.", source.label),
                false,
                now,
            );
        }
    };
    // The album list is read here, under the same lock as the access list.
    // The Luna id goes in the manifest too, read under the same lock.
    let (access, albums, luna_id) = with_conn(db, |c| {
        let access = access_list::for_row(c, &row);
        // `None` when there is no identity here (a lost system DB) or it cannot be
        // read: either way the manifest keeps its Luna id.
        let luna_id = match crate::backup::cloud::identity::load(c) {
            Ok(Some(identity)) => Some(Some(identity.luna_id)),
            Ok(None) => None,
            Err(e) => {
                tracing::warn!(error = %e, "could not read the cloud identity; keeping the manifest's Luna id");
                None
            }
        };
        (access, source_albums(c, &row, &source.root), luna_id)
    });
    let access = access?;

    // Steps 6-9 touch the backup drive; the database lock is not held here.
    let target_name = target.label.clone();
    match sync_target(
        &target,
        &row,
        &source.label,
        walked,
        &access,
        SyncOptions {
            luna_id,
            allow_mass_delete,
        },
        now,
    ) {
        Ok(None) => fail(
            db,
            id,
            &format!(
                "Most of the files in {folder} are gone, so Luna paused this backup to keep their copies. Check {folder}, then run the backup again."
            ),
            true,
            now,
        ),
        Ok(Some(mut outcome)) => {
            // The files are safe at this point, so a problem with the album
            // list is only a note.
            if let Err(e) = albums.and_then(|list| save_albums(&target, &row.id, &list)) {
                tracing::warn!(error = %e, id, "drive backup could not save the album list");
                outcome.notes.push(format!(
                    "Luna couldn't update the album list in this backup on {target_name}. Your files are backed up."
                ));
            }
            #[cfg(test)]
            {
                let hook = BEFORE_RECORD.with(|h| h.borrow_mut().take());
                if let Some(hook) = hook {
                    hook(db);
                }
            }
            // A revoke or a move during the run has already changed the row
            // and, through the grant or move code, possibly the manifest. The
            // row is read and the result recorded under one lock, so nothing
            // can change between the check and the record. When the row no
            // longer matches what the manifest holds, the manifest is fixed
            // (a disk write, so outside the lock) and the row is checked again.
            let mut in_manifest: ManifestState = (
                row.source_drive.clone(),
                source.label.clone(),
                row.source_path.clone(),
                access.clone(),
            );
            loop {
                let Some((state, recorded)) = with_conn(db, |c| -> anyhow::Result<_> {
                    let Some(fresh) = db::get_protection(c, id)? else {
                        return Ok(None);
                    };
                    let fresh_access = access_list::for_row(c, &fresh)?;
                    let state: ManifestState = (
                        fresh.source_drive.clone(),
                        drive_label(c, &fresh.source_drive),
                        fresh.source_path.clone(),
                        fresh_access,
                    );
                    if state == in_manifest {
                        let access_json = serde_json::to_string(&state.3)?;
                        db::record_protection_ok(c, id, now, &access_json)?;
                        db::set_protection_notes(c, id, &outcome.notes.join("\n"))?;
                        return Ok(Some((state, true)));
                    }
                    Ok(Some((state, false)))
                })?
                else {
                    // The backup was removed during the run: nothing to record.
                    return Ok(outcome);
                };
                if recorded {
                    return Ok(outcome);
                }
                let (drive, label, path, grants) = &state;
                if let Err(e) = repair_manifest(&target, id, drive, label, path, grants) {
                    tracing::warn!(error = %e, id, "could not update the backup's manifest after a change");
                }
                #[cfg(test)]
                {
                    let hook = BEFORE_RECHECK.with(|h| h.borrow_mut().take());
                    if let Some(hook) = hook {
                        hook(db);
                    }
                }
                in_manifest = state;
            }
        }
        Err(e) => {
            tracing::warn!(error = %e, id, "drive backup could not write to the backup drive");
            if is_disk_full(&e) {
                fail(
                    db,
                    id,
                    &format!("{target_name} is full. Free up some space on it and try again."),
                    true,
                    now,
                )
            } else {
                fail(
                    db,
                    id,
                    &format!(
                        "Luna couldn't save the backup on {target_name}. Check that the drive is connected and has room, then try again."
                    ),
                    false,
                    now,
                )
            }
        }
    }
}

/// The choices one sync is made with, apart from the copy itself.
#[derive(Default)]
struct SyncOptions {
    /// `Some(id)` sets the manifest's Luna id (`None` inside means no identity
    /// yet); `None` leaves the manifest's current Luna id as it is.
    luna_id: Option<Option<String>>,
    allow_mass_delete: bool,
}

/// Copy `walked` into the backup store, delete what left the source, and
/// save the manifest. `Ok(None)` means the mass-delete guard held and nothing
/// was changed.
fn sync_target(
    target: &Target,
    row: &ProtectionRow,
    source_label: &str,
    walked: Vec<scope::Entry>,
    access: &access_list::AccessList,
    opts: SyncOptions,
    now: i64,
) -> io::Result<Option<RunOutcome>> {
    let SyncOptions {
        luna_id,
        allow_mass_delete,
    } = opts;
    let store = drive_store::Store::open(&target.root, &target.layout, &row.id)?;
    let limits = target.limits;
    let (wanted, notes, kept) = plan_names(walked, limits, &target.label);

    let current = store.current_files()?;
    // Compared by name_key on both sides, so a case-only change on a target
    // that ignores capitals never reads as a deletion.
    let wanted_keys: HashSet<String> = wanted
        .iter()
        .map(|(rel, _)| name_key(rel, limits))
        .chain(kept.iter().map(|rel| name_key(rel, limits)))
        .collect();
    let current_keys: HashSet<String> = current.iter().map(|rel| name_key(rel, limits)).collect();
    let deletions: Vec<String> = current
        .iter()
        .filter(|rel| !wanted_keys.contains(&name_key(rel, limits)))
        .cloned()
        .collect();
    if !allow_mass_delete && status::is_mass_delete(deletions.len(), current.len()) {
        return Ok(None);
    }

    let mut manifest = match store.read_manifest()? {
        Some(manifest) => manifest,
        None => drive_store::Manifest {
            format: drive_store::MANIFEST_FORMAT,
            protection_id: row.id.clone(),
            luna_id: None,
            source_drive_id: row.source_drive.clone(),
            source_drive_label: source_label.to_string(),
            source_path: row.source_path.clone(),
            private_owner: owner_of(row),
            created_by: row.created_by.clone(),
            created_at: row.created_at,
            access: access.clone(),
            last_ok_at: 0,
            deleted: BTreeMap::new(),
            paused_secs: 0,
            paused_since: 0,
        },
    };
    // Who keeps the backup can change (a Resume, an Admin giving a private item
    // away) while its drive is unplugged; the manifest catches up on a good run.
    manifest.created_by = row.created_by.clone();
    manifest.private_owner = owner_of(row);
    // The source is readable again, so the deleted-files clock runs; stamp
    // this run's deletions on that clock.
    // If nobody could look at this backup for a long stretch (both drives
    // away, or Luna off), that time doesn't count toward deleted files aging
    // out. Runs happen every 30 minutes, so a 2-hour gap is a real one.
    const CLOCK_GAP_SECS: i64 = 2 * 60 * 60;
    if manifest.paused_since == 0
        && manifest.last_ok_at > 0
        && now - manifest.last_ok_at > CLOCK_GAP_SECS
    {
        manifest.paused_secs += now - manifest.last_ok_at;
    }
    manifest.resume(now);
    let stamp = manifest.clock(now);

    let mut outcome = RunOutcome {
        notes,
        ..RunOutcome::default()
    };
    // On a target that ignores capitals, a copy saved under another spelling
    // of the same name is the same file: move it aside as replaced (not as a
    // deletion) so the new spelling is the only copy left in `current/`.
    if limits.case_insensitive {
        for (rel, _) in &wanted {
            for old in current.iter().filter(|old| {
                old.as_str() != rel.as_str() && name_key(old, limits) == name_key(rel, limits)
            }) {
                retry_with_room(
                    &store,
                    &mut manifest,
                    now,
                    &mut outcome.notes,
                    &target.label,
                    |_| store.remove(old, now),
                )?;
            }
        }
    }
    for (rel, entry) in &wanted {
        // A file that vanished since the walk is skipped quietly; the next
        // run sees it gone.
        let meta = match fs::metadata(&entry.abs) {
            Ok(meta) => meta,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        let put = match retry_with_room(
            &store,
            &mut manifest,
            now,
            &mut outcome.notes,
            &target.label,
            |_| store.put(rel, &entry.abs, &meta, now),
        ) {
            Ok(put) => put,
            Err(e) if e.kind() == ErrorKind::NotFound && !entry.abs.exists() => continue,
            Err(e) => return Err(e),
        };
        match put {
            drive_store::Put::Unchanged => outcome.unchanged += 1,
            drive_store::Put::Added | drive_store::Put::Updated => outcome.copied += 1,
        }
        // A file that came back is no longer deleted.
        manifest.deleted.remove(rel);
    }
    // A file too big for the target keeps its existing copy: it counts as
    // unchanged and is never a deletion.
    for rel in &kept {
        if current_keys.contains(&name_key(rel, limits)) {
            outcome.unchanged += 1;
        }
    }
    // The manifest lists every deletion before any file leaves `current/`.
    // If the run stops partway, the next run finishes the job and no file is
    // lost from the backup.
    // Thinning runs before the stamps go in: it would drop stamps for files
    // still in `current/`.
    store.thin(&mut manifest, now)?;
    for rel in &deletions {
        manifest.deleted.insert(rel.clone(), stamp);
    }
    manifest.source_drive_label = source_label.to_string();
    manifest.source_drive_id = row.source_drive.clone();
    manifest.source_path = row.source_path.clone();
    manifest.access = access.clone();
    manifest.private_owner = owner_of(row);
    if let Some(luna_id) = luna_id {
        manifest.luna_id = luna_id;
    }
    manifest.last_ok_at = now;
    save_manifest(
        &store,
        &mut manifest,
        now,
        &mut outcome.notes,
        &target.label,
    )?;

    for rel in &deletions {
        #[cfg(test)]
        {
            if FAIL_REMOVAL_OF.with(|f| f.borrow().as_deref() == Some(rel.as_str())) {
                return Err(io::Error::other("injected removal failure"));
            }
        }
        let removed = retry_with_room(
            &store,
            &mut manifest,
            now,
            &mut outcome.notes,
            &target.label,
            |_| store.remove(rel, now),
        )?;
        if removed {
            outcome.removed += 1;
        }
    }
    // Making room during a removal can thin the manifest, so save it again.
    if !deletions.is_empty() {
        save_manifest(
            &store,
            &mut manifest,
            now,
            &mut outcome.notes,
            &target.label,
        )?;
    }
    Ok(Some(outcome))
}

fn is_disk_full(e: &io::Error) -> bool {
    e.kind() == ErrorKind::StorageFull || e.raw_os_error() == Some(28)
}

/// Run one disk write. When the target is full, thin out old versions to make
/// room and try once more. A note says when versions were removed. The error
/// comes back when nothing was freed.
fn retry_with_room<T>(
    store: &drive_store::Store,
    manifest: &mut drive_store::Manifest,
    now: i64,
    notes: &mut Vec<String>,
    target_label: &str,
    mut op: impl FnMut(&mut drive_store::Manifest) -> io::Result<T>,
) -> io::Result<T> {
    match op(manifest) {
        Err(e) if is_disk_full(&e) => {
            // If thinning fails, nothing was freed and the full-disk error stands.
            let freed = store.free_space_by_thinning(manifest, now).unwrap_or(0);
            if freed == 0 {
                return Err(e);
            }
            let note = format!("Removed older versions to make room on {target_label}.");
            if !notes.contains(&note) {
                notes.push(note);
            }
            op(manifest)
        }
        other => other,
    }
}

/// Save the manifest, making room once if the target is full.
fn save_manifest(
    store: &drive_store::Store,
    manifest: &mut drive_store::Manifest,
    now: i64,
    notes: &mut Vec<String>,
    target_label: &str,
) -> io::Result<()> {
    retry_with_room(store, manifest, now, notes, target_label, |m| {
        store.write_manifest(m)
    })
}

/// What a backup's manifest says about its source and who can see it:
/// (source drive id, source drive label, source path, access).
type ManifestState = (String, String, String, access_list::AccessList);

/// Bring the backup drive's manifest in line with the row's source and access.
/// Used when a revoke or a move changed them during a run.
fn repair_manifest(
    target: &Target,
    id: &str,
    drive: &str,
    label: &str,
    path: &str,
    access: &access_list::AccessList,
) -> anyhow::Result<()> {
    let Some(store) = drive_store::Store::existing(&target.root, &target.layout, id) else {
        return Ok(());
    };
    let Some(mut manifest) = store.read_manifest()? else {
        return Ok(());
    };
    manifest.source_drive_id = drive.to_string();
    manifest.source_drive_label = label.to_string();
    manifest.source_path = path.to_string();
    manifest.access = access.clone();
    store.write_manifest(&manifest)?;
    Ok(())
}

#[cfg(test)]
thread_local! {
    /// Test seam: runs once, after a run has copied and before it records its result.
    static BEFORE_RECORD: std::cell::RefCell<Option<BeforeHook>> =
        std::cell::RefCell::new(None);
    /// Test seam: runs once, after a repair of the manifest and before the row is checked again.
    static BEFORE_RECHECK: std::cell::RefCell<Option<BeforeHook>> =
        std::cell::RefCell::new(None);
    /// Test seam: removing this file fails.
    static FAIL_REMOVAL_OF: std::cell::RefCell<Option<String>> =
        const { std::cell::RefCell::new(None) };
}

/// The source drive's albums that belong in a backup. The drive's own
/// database is attached for the read, since albums live there and not in
/// luna.db.
fn source_albums(
    conn: &Connection,
    row: &ProtectionRow,
    source_root: &Path,
) -> anyhow::Result<Vec<albums_export::AlbumExport>> {
    let Some(db_file) = drive_db::find_db_file(source_root) else {
        anyhow::bail!("the source drive has no Luna database");
    };
    conn.execute(
        "ATTACH DATABASE ?1 AS src_drive",
        [db_file.to_string_lossy().as_ref()],
    )?;
    let list = albums_export::export(conn, &row.source_drive, &row.source_path);
    // Detach even when the read failed, so the next run can attach again.
    let detached = conn.execute_batch("DETACH DATABASE src_drive");
    let list = list?;
    detached?;
    Ok(list)
}

/// Write the album list next to the backup's manifest. It goes to a temp file
/// first and is renamed into place, so a failed write never leaves half a list.
fn save_albums(
    target: &Target,
    protection_id: &str,
    list: &[albums_export::AlbumExport],
) -> anyhow::Result<()> {
    let store = drive_store::Store::existing(&target.root, &target.layout, protection_id)
        .ok_or_else(|| anyhow::anyhow!("the backup's folder is missing on the backup drive"))?;
    let body = serde_json::to_vec_pretty(list)?;
    let mut tmp = tempfile::Builder::new()
        .prefix(".albums")
        .rand_bytes(8)
        .tempfile_in(store.root())?;
    tmp.as_file_mut().write_all(&body)?;
    tmp.persist(store.root().join(albums_export::ALBUMS_FILE))
        .map_err(|e| e.error)?;
    Ok(())
}

/// The name each file gets on the target (plan §4), and a note for each one
/// that couldn't keep its own name. Files too big for the target's format are
/// not copied; their rel paths come back in the third list so the caller keeps
/// their existing copies. On a target that ignores capitals, the second of two
/// clashing names is saved as `<stem> (2).<ext>` in the same folder.
fn plan_names(
    mut walked: Vec<scope::Entry>,
    limits: drive_store::FsLimits,
    target_name: &str,
) -> (Vec<(String, scope::Entry)>, Vec<String>, Vec<String>) {
    walked.sort_by(|a, b| a.rel.cmp(&b.rel));
    let mut notes = Vec::new();
    let mut taken: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    let mut kept = Vec::new();
    for entry in walked {
        // A name the target's format can't hold is saved with `_` in place of
        // each refused character, and says so.
        let rel_for_target = if limits.reserved_chars {
            let fixed = sanitize_rel_for_target(&entry.rel);
            if fixed != entry.rel {
                notes.push(format!(
                    "{} has characters {target_name}'s format can't hold, so it was saved as {fixed}.",
                    entry.rel
                ));
            }
            fixed
        } else {
            entry.rel.clone()
        };
        if limits.max_file.is_some_and(|max| entry.size > max) {
            notes.push(format!(
                "{} is too big for {target_name}'s format (largest 4 GB).",
                entry.rel
            ));
            kept.push(rel_for_target.clone());
            continue;
        }
        if taken.insert(name_key(&rel_for_target, limits)) {
            out.push((rel_for_target, entry));
        } else {
            let alt = free_alt_name(&rel_for_target, limits, &mut taken);
            notes.push(format!(
                "{} has the same name as another file on {target_name} apart from capitals, so it was saved as {alt}.",
                entry.rel
            ));
            out.push((alt, entry));
        }
    }
    (out, notes, kept)
}

/// Replace each character the target's format refuses with `_`, folder by
/// folder, and drop a trailing dot or space.
fn sanitize_rel_for_target(rel: &str) -> String {
    rel.split('/')
        .map(|seg| {
            let mut out: String = seg
                .chars()
                .map(|c| {
                    if c.is_control() || crate::files::fsrules::RESERVED_CHARS.contains(&c) {
                        '_'
                    } else {
                        c
                    }
                })
                .collect();
            while out.ends_with('.') || out.ends_with(' ') {
                out.pop();
            }
            // A name of only dots and spaces would end up empty, `.` or `..`.
            if out.is_empty() && !seg.is_empty() {
                out.push('_');
            }
            out
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn name_key(rel: &str, limits: drive_store::FsLimits) -> String {
    if limits.case_insensitive {
        rel.to_lowercase()
    } else {
        rel.to_string()
    }
}

/// `dir/stem (2).ext`, `dir/stem (3).ext`, … — the first free one.
fn free_alt_name(rel: &str, limits: drive_store::FsLimits, taken: &mut HashSet<String>) -> String {
    let (dir, name) = match rel.rfind('/') {
        Some(i) => (&rel[..=i], &rel[i + 1..]),
        None => ("", rel),
    };
    let path = Path::new(name);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or(name);
    let ext = path.extension().and_then(|e| e.to_str());
    let mut n = 2;
    loop {
        let candidate = match ext {
            Some(ext) => format!("{dir}{stem} ({n}).{ext}"),
            None => format!("{dir}{stem} ({n})"),
        };
        if taken.insert(name_key(&candidate, limits)) {
            return candidate;
        }
        n += 1;
    }
}

/// A backup's drive, when it is plugged in and carries its Luna marker.
struct Target {
    root: PathBuf,
    layout: Layout,
    label: String,
    limits: drive_store::FsLimits,
}

/// Is this drive encrypted? Reads the row rather than the mount, because the
/// question is about the drive, not what happens to be open right now.
fn drive_is_encrypted(conn: &Connection, drive_id: &str) -> bool {
    db::get_drive(conn, drive_id)
        .ok()
        .flatten()
        .is_some_and(|d| d.encrypted)
}

/// Refuse a pairing that would write an encrypted drive's files in the clear.
///
/// Encryption protects a drive's contents at rest. Copying those contents onto
/// an unencrypted drive undoes that completely: the backup is plaintext, and
/// whoever picks up the backup drive reads everything. So an encrypted source
/// may only be backed up to an encrypted target. The other direction is fine:
/// a plain source onto an encrypted target is strictly more protection.
///
/// Returns the refusal in plain words, or `None` when the pairing is allowed.
fn refuse_plaintext_backup(
    conn: &Connection,
    source_drive: &str,
    target_drive: &str,
) -> Option<String> {
    if !drive_is_encrypted(conn, source_drive) || drive_is_encrypted(conn, target_drive) {
        return None;
    }
    let source = drive_label(conn, source_drive);
    let target = drive_label(conn, target_drive);
    Some(format!(
        "{source} is encrypted, but {target} isn't. Back up an encrypted drive only to an encrypted drive, so nobody can read the copies without a password."
    ))
}

/// Is this drive locked? A locked drive isn't missing: it needs its password,
/// and backups of it wait for that.
fn drive_is_locked(conn: &Connection, drive_id: &str) -> bool {
    db::get_drive(conn, drive_id)
        .ok()
        .flatten()
        .is_some_and(|d| d.locked)
}

/// Is the drive locked right now, including the moment it is being locked?
/// `files::drive_root` answers "locked" before the database row is updated, so
/// backups must not call that window "not connected".
fn drive_is_locked_now(conn: &Connection, drive_id: &str) -> bool {
    drive_is_locked(conn, drive_id) || crate::drives::crypt::vault::drive_is_locking(drive_id)
}

/// Why a backup is waiting on this drive, in plain words. An erasing or locking
/// drive is not "disconnected": saying so would tell someone to unplug it.
pub(crate) fn waiting_for(conn: &Connection, drive_id: &str) -> String {
    let name = drive_label(conn, drive_id);
    if crate::drives::format::drive_is_formatting(drive_id) {
        format!("Waiting: Luna is erasing {name}.")
    } else if crate::drives::crypt::vault::drive_is_locking(drive_id) {
        format!("Waiting: {name} is being locked. Try again when it finishes.")
    } else if drive_is_locked(conn, drive_id) {
        format!("Waiting: {name} is locked. Unlock it to continue the backups.")
    } else {
        format!("Waiting: {name} isn't connected.")
    }
}

/// Why a new backup can't start yet because this drive isn't ready.
fn not_ready(conn: &Connection, drive_id: &str) -> String {
    let name = drive_label(conn, drive_id);
    if crate::drives::format::drive_is_formatting(drive_id) {
        format!("Luna is erasing {name} right now. Try again when it finishes.")
    } else if crate::drives::crypt::vault::drive_is_locking(drive_id) {
        format!("Luna is locking {name} right now. Try again when it finishes.")
    } else if drive_is_locked(conn, drive_id) {
        format!("Unlock {name} first, then try again.")
    } else {
        format!("Connect {name} first, then try again.")
    }
}

fn connected(conn: &Connection, drive_id: &str) -> Option<Target> {
    let drive = files::drive_root(conn, drive_id).ok()?;
    let root = PathBuf::from(&drive.mount_point);
    let layout = Layout::detect(&root)?;
    let limits = drive_store::fs_limits(&root);
    Some(Target {
        root,
        layout,
        label: label_or_default(&drive.label),
        limits,
    })
}

fn drive_label(conn: &Connection, drive_id: &str) -> String {
    let label = db::get_drive(conn, drive_id)
        .ok()
        .flatten()
        .map(|d| d.label)
        .unwrap_or_default();
    label_or_default(&label)
}

fn label_or_default(label: &str) -> String {
    if label.trim().is_empty() {
        "Unnamed drive".to_string()
    } else {
        label.to_string()
    }
}

/// The folder's own name, or the drive's name for a whole drive.
fn folder_name(source_path: &str, drive_label: &str) -> String {
    source_path
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| drive_label.to_string())
}

/// Why the person a backup belongs to may not read the folder it copies any
/// more, in plain words. A row rebuilt from a drive's manifest is not checked
/// against the access rules when it comes back, so a crafted manifest could
/// name any folder on any drive and have Luna copy it every 30 minutes. The
/// same rule as `create` applies here: Read on the folder, and a private
/// folder belongs to its owner alone.
fn unreadable_source(
    conn: &Connection,
    row: &ProtectionRow,
    folder: &str,
    drive_label: &str,
) -> Option<String> {
    let user = match db::get_user(conn, &row.created_by) {
        Ok(Some(user)) => crate::auth::CurrentUser {
            id: user.id,
            username: user.username,
            role: user.role,
        },
        // A shared backup carries on when the Member who started it is deleted: it
        // never depended on their account. Its Read check was made when it started
        // (or by whoever resumed it), and a row rebuilt from a drive stays paused
        // until someone resumes it and becomes its keeper.
        _ if row.private_owner.is_empty() => return None,
        _ => {
            return Some(format!(
                "Luna can't copy {folder} on {drive_label} because the person this private item belongs to is no longer here."
            ));
        }
    };
    // A private item's backup belongs to its owner (see `create`).
    if !row.private_owner.is_empty() && row.private_owner != user.id {
        return Some(format!(
            "Only {} can back up {folder} on {drive_label}.",
            owner_name(conn, &row.private_owner)
        ));
    }
    let norm = crate::access::normalize_subject_path(&row.source_path);
    if !crate::auth::has_cap(
        &user,
        conn,
        &row.source_drive,
        &norm,
        crate::access::CAP_VIEW,
    ) {
        return Some(format!(
            "Luna can't copy {folder} on {drive_label} because the person who set up this backup no longer has Read access to it."
        ));
    }
    None
}

/// The backup of a parent folder that has taken over `row`, and a plain sentence saying so.
/// None when nothing covers it.
pub fn covered_by(conn: &Connection, row: &ProtectionRow) -> Option<(ProtectionRow, String)> {
    let parent = db::covering_protection(conn, row).ok().flatten()?;
    let label = drive_label(conn, &parent.source_drive);
    let folder = folder_name(&parent.source_path, &label);
    let message = format!("Included in the backup of \"{folder}\".");
    Some((parent, message))
}

fn backup_state(row: &ProtectionRow, now: i64) -> status::BackupState {
    status::state(
        status::Record {
            last_ok_at: row.last_ok_at,
            failing_since: row.failing_since,
            last_error: &row.last_error,
            hard: row.hard,
            since: row.created_at,
        },
        now,
    )
}

/// Freeze the backup's deleted-files clock. Best-effort: a failure is logged,
/// and the run still reports why it stopped.
fn pause_clock(target: &Target, id: &str, now: i64) {
    let Some(store) = drive_store::Store::existing(&target.root, &target.layout, id) else {
        return;
    };
    let result = store.read_manifest().and_then(|manifest| match manifest {
        Some(mut manifest) => {
            manifest.pause(now);
            store.write_manifest(&manifest)
        }
        None => Ok(()),
    });
    if let Err(e) = result {
        tracing::warn!(error = %e, id, "could not pause the deleted-files clock");
    }
}

fn source_gone(
    db: &crate::Db,
    row: &ProtectionRow,
    target: &Target,
    now: i64,
    reason: &str,
) -> anyhow::Result<RunOutcome> {
    pause_clock(target, &row.id, now);
    with_conn(db, |c| {
        db::set_protection_state(c, &row.id, db::PROTECTION_SOURCE_GONE, reason)
    })?;
    Ok(problem_outcome(reason))
}

pub(crate) const FOLDER_GONE_REASON: &str =
    "The folder was deleted or moved somewhere Luna can't follow.";

/// Only a folder that is really missing counts as gone. Anything else (no
/// permission, a disk error) is a passing problem.
fn is_not_found(e: &files::FilesError) -> bool {
    match e {
        files::FilesError::Io(e) => e.kind() == ErrorKind::NotFound,
        files::FilesError::Path(luna_core::path::PathError::NotFound(e)) => {
            e.kind() == ErrorKind::NotFound
        }
        _ => false,
    }
}

/// Record a failed run on the row and report it as an empty outcome.
fn fail(
    db: &crate::Db,
    id: &str,
    message: &str,
    hard: bool,
    now: i64,
) -> anyhow::Result<RunOutcome> {
    with_conn(db, |c| {
        db::record_protection_error(c, id, message, hard, now)
    })?;
    Ok(problem_outcome(message))
}

/// Run `f` with the database lock held. The lock is taken and released per
/// call, so copying never happens under it.
fn with_conn<T>(db: &crate::Db, f: impl FnOnce(&Connection) -> T) -> T {
    let conn = db.lock().unwrap_or_else(|p| p.into_inner());
    f(&conn)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::CurrentUser;
    use luna_core::marker::{Marker, pick_prefix};

    const NOW: i64 = 1_800_000_000;

    #[test]
    fn names_exfat_refuses_are_made_to_fit() {
        assert_eq!(sanitize_rel_for_target("Docs/a:b?.txt"), "Docs/a_b_.txt");
        assert_eq!(sanitize_rel_for_target("Docs/notes. "), "Docs/notes");
        // Only dots and spaces: never `.`, `..` or an empty folder name.
        assert_eq!(sanitize_rel_for_target("Docs/.../a.txt"), "Docs/_/a.txt");
        assert_eq!(sanitize_rel_for_target("Docs/. ./a.txt"), "Docs/_/a.txt");
        assert_eq!(sanitize_rel_for_target("Docs/.hidden"), "Docs/.hidden");
    }

    struct Setup {
        _dir: tempfile::TempDir,
        db: crate::Db,
        admin: CurrentUser,
        src: String,
        src_root: PathBuf,
        tgt: String,
        tgt_root: PathBuf,
    }

    fn new_drive(dir: &Path, conn: &Connection, id: &str, label: &str) -> PathBuf {
        let root = dir.join(id);
        fs::create_dir_all(&root).unwrap();
        let prefix = pick_prefix(&root).unwrap();
        drop(
            crate::drives::drive_db::create(&root, &Marker::new(id.to_string(), label), &prefix)
                .unwrap(),
        );
        db::upsert_drive(conn, id, label, "as_is", "ext4", id, root.to_str().unwrap()).unwrap();
        root
    }

    /// Two drives with markers ("Photos" source, "Backup" target) and a
    /// `Docs` folder on the source.
    fn setup() -> Setup {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::insert_user(&conn, "admin", "admin", "Admin", "", "admin").unwrap();
        let src = "drive-src".to_string();
        let tgt = "drive-tgt".to_string();
        let src_root = new_drive(dir.path(), &conn, &src, "Photos");
        let tgt_root = new_drive(dir.path(), &conn, &tgt, "Backup");
        fs::create_dir_all(src_root.join("Docs")).unwrap();
        Setup {
            _dir: dir,
            db: crate::Db::new(conn),
            admin: CurrentUser {
                id: "admin".into(),
                username: "admin".into(),
                role: "admin".into(),
            },
            src,
            src_root,
            tgt,
            tgt_root,
        }
    }

    fn docs(s: &Setup) -> PathBuf {
        s.src_root.join("Docs")
    }

    /// Make `Docs` a private item owned by `owner`. A private item lives on
    /// disk under its `.luna-<prefix>-<id>` name, so move the folder there and
    /// return that disk path.
    fn make_private_docs(s: &Setup, owner: &str) -> PathBuf {
        crate::private::create(&s.src_root, "Docs", owner).unwrap();
        let disk = s
            .src_root
            .join(crate::private::disk_rel(&s.src_root, "Docs"));
        fs::rename(docs(s), &disk).unwrap();
        disk
    }

    fn write(path: &Path, body: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, body).unwrap();
    }

    fn make_backup(s: &Setup) -> String {
        let conn = s.db.lock().unwrap();
        create(&conn, &s.admin, &s.src, "Docs", &s.tgt).unwrap().id
    }

    /// Mark a drive encrypted or not, the way the format run does.
    fn set_encrypted(s: &Setup, drive_id: &str, encrypted: bool) {
        let conn = s.db.lock().unwrap();
        db::set_drive_encrypted(&conn, drive_id, encrypted).unwrap();
    }

    #[test]
    fn an_encrypted_drive_cannot_be_backed_up_to_a_plain_one() {
        // The whole point of encrypting a drive is that its contents are
        // unreadable at rest. A plaintext copy on a plain drive gives that
        // away, and nothing else in the system would notice.
        let s = setup();
        set_encrypted(&s, &s.src, true);
        let conn = s.db.lock().unwrap();
        let refused = create(&conn, &s.admin, &s.src, "Docs", &s.tgt).unwrap_err();
        assert!(refused.0.contains("encrypted"), "got: {}", refused.0);
        assert!(
            refused.0.contains("Backup"),
            "names the target: {}",
            refused.0
        );
    }

    #[test]
    fn an_encrypted_drive_can_be_backed_up_to_an_encrypted_one() {
        let s = setup();
        set_encrypted(&s, &s.src, true);
        set_encrypted(&s, &s.tgt, true);
        let conn = s.db.lock().unwrap();
        assert!(create(&conn, &s.admin, &s.src, "Docs", &s.tgt).is_ok());
    }

    #[test]
    fn a_plain_drive_can_be_backed_up_to_an_encrypted_one() {
        // Strictly more protection than the source had, so not refused.
        let s = setup();
        set_encrypted(&s, &s.tgt, true);
        let conn = s.db.lock().unwrap();
        assert!(create(&conn, &s.admin, &s.src, "Docs", &s.tgt).is_ok());
    }

    #[test]
    fn encrypting_the_source_later_stops_an_existing_backup() {
        // A backup can be created while both drives are plain, then the source
        // is encrypted. The rule has to be re-checked on every run or the next
        // one silently writes the files in the clear.
        let s = setup();
        let id = make_backup(&s);
        set_encrypted(&s, &s.src, true);

        let outcome = run(&s.db, &id, NOW).unwrap();
        let problem = outcome.problem.expect("the run must refuse");
        assert!(problem.contains("encrypted"), "got: {problem}");
        // Hard: retrying cannot fix it, a person has to act.
        assert!(row(&s, &id).hard);
    }

    #[test]
    fn decrypting_the_target_later_stops_an_existing_backup() {
        // The same hazard from the other side.
        let s = setup();
        set_encrypted(&s, &s.src, true);
        set_encrypted(&s, &s.tgt, true);
        let id = make_backup(&s);
        set_encrypted(&s, &s.tgt, false);

        let outcome = run(&s.db, &id, NOW).unwrap();
        assert!(outcome.problem.is_some_and(|p| p.contains("encrypted")));
    }

    #[test]
    fn a_locked_drive_pauses_its_backups_in_words_that_say_so() {
        // Both encrypted, so the pairing is fine; then the source is locked.
        let s = setup();
        set_encrypted(&s, &s.src, true);
        set_encrypted(&s, &s.tgt, true);
        let id = make_backup(&s);
        {
            let conn = s.db.lock().unwrap();
            db::set_drive_locked(&conn, &s.src, true).unwrap();
        }
        let outcome = run(&s.db, &id, NOW).unwrap();
        let problem = outcome
            .problem
            .expect("a locked source cannot be backed up");
        assert!(problem.contains("Photos is locked"), "got: {problem}");
        assert!(!problem.contains("isn't connected"), "got: {problem}");
        // Not hard: unlocking is all it takes.
        assert!(!row(&s, &id).hard);
        // A new backup says to unlock, not to connect.
        let conn = s.db.lock().unwrap();
        let refused = create(&conn, &s.admin, &s.src, "Docs", &s.tgt).unwrap_err();
        assert!(
            refused.0.contains("Unlock Photos first"),
            "got: {}",
            refused.0
        );
    }

    #[test]
    fn a_locked_target_pauses_its_backups_and_is_not_called_missing() {
        let s = setup();
        set_encrypted(&s, &s.src, true);
        set_encrypted(&s, &s.tgt, true);
        let id = make_backup(&s);
        {
            let conn = s.db.lock().unwrap();
            db::set_drive_locked(&conn, &s.tgt, true).unwrap();
        }
        let outcome = run(&s.db, &id, NOW).unwrap();
        let problem = outcome
            .problem
            .expect("a locked target cannot be backed up");
        assert!(problem.contains("Backup is locked"), "got: {problem}");
        assert!(!problem.contains("isn't connected"), "got: {problem}");
        assert!(!row(&s, &id).hard);
        let conn = s.db.lock().unwrap();
        let refused = create(&conn, &s.admin, &s.src, "Docs", &s.tgt).unwrap_err();
        assert!(
            refused.0.contains("Unlock Backup first"),
            "got: {}",
            refused.0
        );
    }

    #[test]
    fn a_drive_being_locked_or_erased_is_not_called_disconnected() {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let id = "lock-state-test".to_string();
        db::upsert_drive(&conn, &id, "Archive", "as_is", "ext4", "sdx", "").unwrap();

        let _locking = crate::drives::crypt::vault::LockingDriveGuard::new(&id);
        let waiting = waiting_for(&conn, &id);
        assert!(waiting.contains("being locked"), "got: {waiting}");
        assert!(!waiting.contains("isn't connected"), "got: {waiting}");
        assert!(not_ready(&conn, &id).contains("locking Archive"));
        drop(_locking);

        let _erasing = crate::drives::format::FormattingDriveGuard::new(&id);
        let waiting = waiting_for(&conn, &id);
        assert!(waiting.contains("erasing Archive"), "got: {waiting}");
        assert!(!waiting.contains("isn't connected"), "got: {waiting}");
        assert!(not_ready(&conn, &id).contains("erasing Archive"));
    }

    fn row(s: &Setup, id: &str) -> ProtectionRow {
        let conn = s.db.lock().unwrap();
        db::get_protection(&conn, id).unwrap().unwrap()
    }

    fn store(s: &Setup, id: &str) -> drive_store::Store {
        let layout = Layout::detect(&s.tgt_root).unwrap();
        drive_store::Store::existing(&s.tgt_root, &layout, id).unwrap()
    }

    fn manifest(s: &Setup, id: &str) -> drive_store::Manifest {
        store(s, id).read_manifest().unwrap().unwrap()
    }

    #[test]
    fn create_refuses_whole_drive_for_non_admin() {
        let s = setup();
        let member = CurrentUser {
            id: "m".into(),
            username: "m".into(),
            role: "member".into(),
        };
        let conn = s.db.lock().unwrap();
        let err = create(&conn, &member, &s.src, "", &s.tgt).unwrap_err();
        assert_eq!(err.0, "Only an Admin can back up a whole drive.");
    }

    #[test]
    fn create_refuses_member_without_read_on_source() {
        let s = setup();
        let member = CurrentUser {
            id: "m".into(),
            username: "m".into(),
            role: "member".into(),
        };
        let conn = s.db.lock().unwrap();
        let err = create(&conn, &member, &s.src, "Docs", &s.tgt).unwrap_err();
        assert_eq!(err.0, "You need Read access to this folder to back it up.");
    }

    #[test]
    fn a_row_its_person_cannot_read_is_not_copied() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        // The row a crafted drive's manifest creates at boot: the member's
        // name, but the member has no grant on "Docs".
        {
            let conn = s.db.lock().unwrap();
            db::insert_user(&conn, "member", "member", "Member", "", "member").unwrap();
            db::insert_protection(
                &conn,
                &db::NewProtection {
                    id: "forged",
                    kind: db::PROTECTION_DRIVE,
                    source_drive: &s.src,
                    source_path: "Docs",
                    target_drive: &s.tgt,
                    private_owner: "",
                    created_by: "member",
                    created_at: 1,
                },
            )
            .unwrap();
            let access = access_list::AccessList {
                users: vec!["member".into()],
                admins: false,
            };
            db::set_protection_access(&conn, "forged", &serde_json::to_string(&access).unwrap())
                .unwrap();
        }

        let outcome = run(&s.db, "forged", NOW).unwrap();
        let problem = outcome.problem.expect("the run must refuse");
        assert!(problem.contains("Read access"), "got: {problem}");
        assert!(row(&s, "forged").hard);
        assert!(
            drive_store::Store::existing(
                &s.tgt_root,
                &Layout::detect(&s.tgt_root).unwrap(),
                "forged"
            )
            .is_none(),
            "nothing may be written to the backup drive"
        );

        // A real grant on the folder lets it run, as a normal backup would.
        {
            let conn = s.db.lock().unwrap();
            db::insert_access_member(
                &conn,
                &db::AccessMemberRow {
                    id: "grant-docs".into(),
                    subject_kind: crate::access::KIND_PATH.into(),
                    drive_id: s.src.clone(),
                    path: "Docs".into(),
                    album_id: String::new(),
                    user_id: "member".into(),
                    caps: crate::access::CAP_VIEW,
                    created_by: "admin".into(),
                },
            )
            .unwrap();
        }
        let outcome = run(&s.db, "forged", NOW + 60).unwrap();
        assert_eq!(outcome.problem, None);
        assert_eq!(outcome.copied, 1);
    }

    #[test]
    fn a_row_for_someone_elses_private_item_is_not_copied() {
        let s = setup();
        let disk = make_private_docs(&s, "admin");
        write(&disk.join("a.txt"), "one");
        // A crafted manifest names the member as the one who made the backup
        // of the Admin's private item.
        {
            let conn = s.db.lock().unwrap();
            db::insert_user(&conn, "member", "member", "Member", "", "member").unwrap();
            db::insert_protection(
                &conn,
                &db::NewProtection {
                    id: "forged-private",
                    kind: db::PROTECTION_DRIVE,
                    source_drive: &s.src,
                    source_path: "Docs",
                    target_drive: &s.tgt,
                    private_owner: "admin",
                    created_by: "member",
                    created_at: 1,
                },
            )
            .unwrap();
        }

        let outcome = run(&s.db, "forged-private", NOW).unwrap();
        let problem = outcome.problem.expect("the run must refuse");
        assert!(problem.contains("Only Admin"), "got: {problem}");
    }

    #[test]
    fn create_refuses_same_drive() {
        let s = setup();
        let conn = s.db.lock().unwrap();
        let err = create(&conn, &s.admin, &s.src, "Docs", &s.src).unwrap_err();
        assert_eq!(
            err.0,
            "A backup has to go on a different drive from the folder it copies."
        );
    }

    #[test]
    fn create_returns_existing_backup_for_same_pair() {
        let s = setup();
        let first = make_backup(&s);
        let again = make_backup(&s);
        assert_eq!(first, again);
    }

    #[test]
    fn first_run_copies_and_second_run_is_unchanged() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        write(&docs(&s).join("sub/b.txt"), "two");
        let id = make_backup(&s);

        let first = run(&s.db, &id, NOW).unwrap();
        assert_eq!(
            first,
            RunOutcome {
                copied: 2,
                ..RunOutcome::default()
            }
        );

        let second = run(&s.db, &id, NOW + 60).unwrap();
        assert_eq!(
            second,
            RunOutcome {
                unchanged: 2,
                ..RunOutcome::default()
            }
        );

        let r = row(&s, &id);
        assert_eq!(r.state, db::PROTECTION_ACTIVE);
        assert_eq!(r.last_ok_at, NOW + 60);
        assert!(r.last_error.is_empty());
    }

    #[test]
    fn modified_file_keeps_previous_copy_in_versions() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();

        write(&docs(&s).join("a.txt"), "one, but longer now");
        let outcome = run(&s.db, &id, NOW + 60).unwrap();
        assert_eq!(outcome.copied, 1);
        assert_eq!(store(&s, &id).version_times().unwrap().len(), 1);
    }

    #[test]
    fn deleted_file_is_recorded_in_manifest() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        write(&docs(&s).join("b.txt"), "two");
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();

        fs::remove_file(docs(&s).join("a.txt")).unwrap();
        let outcome = run(&s.db, &id, NOW + 60).unwrap();
        assert_eq!(outcome.removed, 1);
        assert!(manifest(&s, &id).deleted.contains_key("a.txt"));
        assert_eq!(
            store(&s, &id).current_files().unwrap(),
            vec!["b.txt".to_string()]
        );
    }

    #[test]
    fn failed_run_keeps_deleted_files_listed() {
        let s = setup();
        for name in ["a.txt", "b.txt", "c.txt", "d.txt"] {
            write(&docs(&s).join(name), "x");
        }
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();

        fs::remove_file(docs(&s).join("a.txt")).unwrap();
        fs::remove_file(docs(&s).join("b.txt")).unwrap();
        FAIL_REMOVAL_OF.with(|f| *f.borrow_mut() = Some("b.txt".into()));
        run(&s.db, &id, NOW + 60).unwrap();
        FAIL_REMOVAL_OF.with(|f| *f.borrow_mut() = None);

        // a.txt was moved aside; b.txt is still in current/ and both are listed.
        let deleted = manifest(&s, &id).deleted;
        assert!(deleted.contains_key("a.txt"));
        assert!(deleted.contains_key("b.txt"));
        assert_eq!(
            store(&s, &id).current_files().unwrap(),
            vec![
                "b.txt".to_string(),
                "c.txt".to_string(),
                "d.txt".to_string()
            ]
        );

        // The next clean run finishes the removal and keeps both entries.
        let outcome = run(&s.db, &id, NOW + 120).unwrap();
        assert_eq!(outcome.removed, 1);
        assert_eq!(
            store(&s, &id).current_files().unwrap(),
            vec!["c.txt".to_string(), "d.txt".to_string()]
        );
        let deleted = manifest(&s, &id).deleted;
        assert!(deleted.contains_key("a.txt"));
        assert!(deleted.contains_key("b.txt"));
    }

    #[test]
    fn revoked_access_survives_a_run_in_progress() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        {
            let conn = s.db.lock().unwrap();
            db::insert_user(&conn, "member", "member", "Member", "", "member").unwrap();
            db::insert_access_member(
                &conn,
                &db::AccessMemberRow {
                    id: "grant-1".into(),
                    subject_kind: crate::access::KIND_PATH.into(),
                    drive_id: s.src.clone(),
                    path: "Docs".into(),
                    album_id: String::new(),
                    user_id: "member".into(),
                    caps: crate::access::CAP_VIEW,
                    created_by: "admin".into(),
                },
            )
            .unwrap();
        }
        run(&s.db, &id, NOW).unwrap();
        assert!(row(&s, &id).access_json.contains("member"));

        // Revoke the grant while the next run is copying.
        let src = s.src.clone();
        BEFORE_RECORD.with(|h| {
            *h.borrow_mut() = Some(Box::new(move |db: &crate::Db| {
                let conn = db.lock().unwrap();
                db::delete_access_member(&conn, "grant-1").unwrap();
                ops::on_grants_changed(&conn, &src);
            }));
        });
        run(&s.db, &id, NOW + 60).unwrap();

        assert!(!row(&s, &id).access_json.contains("member"));
        assert!(
            !manifest(&s, &id)
                .access
                .users
                .contains(&"member".to_string())
        );
    }

    #[test]
    fn revoke_between_repair_and_recheck_survives_the_run() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        {
            let conn = s.db.lock().unwrap();
            db::insert_user(&conn, "member", "member", "Member", "", "member").unwrap();
            db::insert_user(&conn, "friend", "friend", "Friend", "", "member").unwrap();
            for (grant, user) in [("grant-1", "member"), ("grant-2", "friend")] {
                db::insert_access_member(
                    &conn,
                    &db::AccessMemberRow {
                        id: grant.into(),
                        subject_kind: crate::access::KIND_PATH.into(),
                        drive_id: s.src.clone(),
                        path: "Docs".into(),
                        album_id: String::new(),
                        user_id: user.into(),
                        caps: crate::access::CAP_VIEW,
                        created_by: "admin".into(),
                    },
                )
                .unwrap();
            }
        }
        run(&s.db, &id, NOW).unwrap();
        assert!(row(&s, &id).access_json.contains("friend"));

        // Revoke "member" while the run copies, so the manifest needs repair.
        // Then revoke "friend" after that repair and before the row is checked again.
        let src = s.src.clone();
        BEFORE_RECORD.with(|h| {
            *h.borrow_mut() = Some(Box::new(move |db: &crate::Db| {
                let conn = db.lock().unwrap();
                db::delete_access_member(&conn, "grant-1").unwrap();
                ops::on_grants_changed(&conn, &src);
            }));
        });
        let src = s.src.clone();
        BEFORE_RECHECK.with(|h| {
            *h.borrow_mut() = Some(Box::new(move |db: &crate::Db| {
                let conn = db.lock().unwrap();
                db::delete_access_member(&conn, "grant-2").unwrap();
                ops::on_grants_changed(&conn, &src);
            }));
        });
        run(&s.db, &id, NOW + 60).unwrap();

        assert!(!row(&s, &id).access_json.contains("member"));
        assert!(!row(&s, &id).access_json.contains("friend"));
        let m = manifest(&s, &id);
        assert!(!m.access.users.contains(&"member".to_string()));
        assert!(!m.access.users.contains(&"friend".to_string()));
    }

    #[test]
    fn move_to_another_drive_during_a_run_updates_the_manifest() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();
        {
            let conn = s.db.lock().unwrap();
            new_drive(s._dir.path(), &conn, "drive-shelf", "Shelf");
        }

        // Move the folder to the other drive while the next run is copying.
        let src = s.src.clone();
        BEFORE_RECORD.with(|h| {
            *h.borrow_mut() = Some(Box::new(move |db: &crate::Db| {
                let conn = db.lock().unwrap();
                ops::on_moved(&conn, &src, "Docs", "drive-shelf", "Papers");
            }));
        });
        run(&s.db, &id, NOW + 60).unwrap();

        assert_eq!(row(&s, &id).source_drive, "drive-shelf");
        let m = manifest(&s, &id);
        assert_eq!(m.source_drive_id, "drive-shelf");
        assert_eq!(m.source_drive_label, "Shelf");
        assert_eq!(m.source_path, "Papers");
    }

    #[test]
    fn move_during_a_run_survives_it() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();

        // Move the folder while the next run is copying.
        let src = s.src.clone();
        BEFORE_RECORD.with(|h| {
            *h.borrow_mut() = Some(Box::new(move |db: &crate::Db| {
                let conn = db.lock().unwrap();
                ops::on_moved(&conn, &src, "Docs", &src, "Papers");
            }));
        });
        run(&s.db, &id, NOW + 60).unwrap();

        assert_eq!(row(&s, &id).source_path, "Papers");
        assert_eq!(manifest(&s, &id).source_path, "Papers");
    }

    #[test]
    fn mass_delete_guard_holds_until_overridden() {
        let s = setup();
        for i in 0..30 {
            write(&docs(&s).join(format!("f{i}.txt")), "x");
        }
        let id = make_backup(&s);
        assert_eq!(run(&s.db, &id, NOW).unwrap().copied, 30);

        for i in 0..25 {
            fs::remove_file(docs(&s).join(format!("f{i}.txt"))).unwrap();
        }
        let held = run(&s.db, &id, NOW + 60).unwrap();
        assert_eq!(held.removed, 0);
        assert!(
            held.problem
                .as_deref()
                .unwrap()
                .starts_with("Most of the files in Docs are gone")
        );
        let r = row(&s, &id);
        assert!(r.hard);
        assert!(
            r.last_error
                .starts_with("Most of the files in Docs are gone")
        );
        assert_eq!(store(&s, &id).current_files().unwrap().len(), 30);

        let forced = run_allowing_mass_delete(&s.db, &id, NOW + 120).unwrap();
        assert_eq!(forced.removed, 25);
        assert!(row(&s, &id).last_error.is_empty());
        assert_eq!(store(&s, &id).current_files().unwrap().len(), 5);
    }

    #[test]
    fn missing_source_drive_is_soft_and_pauses_clock() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();

        {
            let conn = s.db.lock().unwrap();
            db::set_drive_state(&conn, &s.src, "missing").unwrap();
        }
        run(&s.db, &id, NOW + 100).unwrap();

        let r = row(&s, &id);
        assert_eq!(r.last_error, "Waiting: Photos isn't connected.");
        assert!(!r.hard);
        assert_eq!(manifest(&s, &id).paused_since, NOW + 100);
    }

    #[test]
    fn forgotten_source_drive_keeps_copies_and_pauses_clock() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();

        with_conn(&s.db, |c| db::delete_drive_cascade(c, &s.src)).unwrap();
        run_all(&s.db, NOW + 60);

        let backup = row(&s, &id);
        assert_eq!(backup.state, db::PROTECTION_SOURCE_GONE);
        assert_eq!(backup.stop_reason, db::DRIVE_FORGOTTEN_REASON);
        assert_eq!(manifest(&s, &id).paused_since, NOW + 60);
        assert_eq!(store(&s, &id).current_files().unwrap().len(), 1);
    }

    #[test]
    fn source_folder_gone_waits_and_revives_when_back() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();

        fs::remove_dir_all(docs(&s)).unwrap();
        let gone = run(&s.db, &id, NOW + 60).unwrap();
        assert_eq!(
            gone.problem.as_deref(),
            Some("The folder was deleted or moved somewhere Luna can't follow.")
        );
        let r = row(&s, &id);
        assert_eq!(r.state, db::PROTECTION_SOURCE_GONE);
        assert_eq!(
            r.stop_reason,
            "The folder was deleted or moved somewhere Luna can't follow."
        );
        assert!(manifest(&s, &id).paused_since > 0);

        // Back again (restored from the trash): the backup runs on its own.
        fs::create_dir_all(docs(&s)).unwrap();
        write(&docs(&s).join("a.txt"), "one");
        let back = run(&s.db, &id, NOW + 120).unwrap();
        assert_eq!(back.copied + back.unchanged, 1);
        assert_eq!(back.problem, None);
        let r = row(&s, &id);
        assert_eq!(r.state, db::PROTECTION_ACTIVE);
        assert!(r.last_error.is_empty());
        assert_eq!(manifest(&s, &id).paused_since, 0);
    }

    #[test]
    fn create_revives_a_backup_whose_folder_was_gone() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();

        fs::remove_dir_all(docs(&s)).unwrap();
        run(&s.db, &id, NOW + 60).unwrap();
        assert_eq!(row(&s, &id).state, db::PROTECTION_SOURCE_GONE);

        fs::create_dir_all(docs(&s)).unwrap();
        assert_eq!(make_backup(&s), id);
        assert_eq!(row(&s, &id).state, db::PROTECTION_ACTIVE);
    }

    #[test]
    fn stopped_backup_stays_stopped_and_says_why() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        with_conn(&s.db, |c| {
            db::set_protection_state(c, &id, db::PROTECTION_STOPPED, "Stopped for testing.")
        })
        .unwrap();

        let r = run(&s.db, &id, NOW).unwrap();
        assert_eq!(r.problem.as_deref(), Some("Stopped for testing."));
        assert_eq!(row(&s, &id).state, db::PROTECTION_STOPPED);
    }

    #[test]
    fn a_backup_rebuilt_from_its_drive_waits_until_resumed() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();
        // The database is lost: the backup row and every account are gone and
        // a new Admin is set up. The drive still holds the backup's manifest,
        // naming a creator this Luna has never heard of.
        with_conn(&s.db, |c| {
            c.execute("DELETE FROM protections WHERE id = ?1", [&id])?;
            c.execute("DELETE FROM users", [])?;
            crate::db::insert_user(c, "new-admin", "newadmin", "New Admin", "", "admin")
        })
        .unwrap();
        assert_eq!(with_conn(&s.db, rebuild_from_manifests), 1);
        assert_eq!(row(&s, &id).state, db::PROTECTION_PAUSED);
        write(&docs(&s).join("b.txt"), "two");

        // Neither the schedule nor "Back up now" runs it.
        run_all(&s.db, NOW + 60);
        let manual = run(&s.db, &id, NOW + 120).unwrap();
        assert_eq!(manual.problem.as_deref(), Some(PAUSED_REASON));
        assert_eq!(manual.copied, 0);
        assert_eq!(row(&s, &id).state, db::PROTECTION_PAUSED);

        // Resumed once, it runs as before.
        let resumed = with_conn(&s.db, |c| resume(c, &id, "new-admin"))
            .unwrap()
            .unwrap();
        assert_eq!(resumed.state, db::PROTECTION_ACTIVE);
        assert!(resumed.stop_reason.is_empty());
        assert_eq!(resumed.created_by, "new-admin", "the resumer keeps it now");
        let after = run(&s.db, &id, NOW + 180).unwrap();
        assert_eq!(after.problem, None);
        assert_eq!(after.copied + after.unchanged, 2);
        // The drive's own record names the new keeper too.
        let store = drive_store::Store::existing(&s.tgt_root, &layout_of(&s), &id).unwrap();
        assert_eq!(
            store.read_manifest().unwrap().unwrap().created_by,
            "new-admin"
        );
    }

    fn layout_of(s: &Setup) -> Layout {
        Layout::detect(&s.tgt_root).unwrap()
    }

    #[test]
    fn a_shared_backup_keeps_running_after_the_member_who_started_it_is_deleted() {
        let s = setup();
        with_conn(&s.db, |c| {
            crate::db::insert_user(c, "sam", "sam", "Sam", "", "member")
        })
        .unwrap();
        let sam = CurrentUser {
            id: "sam".into(),
            username: "sam".into(),
            role: "member".into(),
        };
        write(&docs(&s).join("a.txt"), "one");
        let id = with_conn(&s.db, |c| {
            // Sam may read the folder and write to the backup drive.
            for (n, (drive, path, caps)) in [
                (&s.src, "Docs", crate::access::CAP_VIEW),
                (&s.tgt, "", crate::access::CAP_ALL),
            ]
            .into_iter()
            .enumerate()
            {
                db::insert_access_member(
                    c,
                    &db::AccessMemberRow {
                        id: format!("grant-{n}"),
                        subject_kind: crate::access::KIND_PATH.into(),
                        drive_id: drive.clone(),
                        path: path.into(),
                        album_id: String::new(),
                        user_id: "sam".into(),
                        caps,
                        created_by: "admin".into(),
                    },
                )
                .unwrap();
            }
            create(c, &sam, &s.src, "Docs", &s.tgt).map(|r| r.id)
        })
        .unwrap();
        assert_eq!(run(&s.db, &id, NOW).unwrap().problem, None);

        with_conn(&s.db, |c| crate::db::delete_user(c, "sam")).unwrap();
        write(&docs(&s).join("b.txt"), "two");
        let after = run(&s.db, &id, NOW + 60).unwrap();
        assert_eq!(
            after.problem, None,
            "the backup does not depend on Sam's account"
        );
        assert_eq!(row(&s, &id).last_error, "");
    }

    #[test]
    fn a_private_backup_waits_while_its_owner_is_not_a_person_here() {
        let s = setup();
        make_private_docs(&s, "stranger");
        with_conn(&s.db, |c| {
            db::insert_protection(
                c,
                &db::NewProtection {
                    id: "p1",
                    kind: db::PROTECTION_DRIVE,
                    source_drive: &s.src,
                    source_path: "Docs",
                    target_drive: &s.tgt,
                    private_owner: "stranger",
                    created_by: "stranger",
                    created_at: NOW,
                },
            )
            .unwrap();
            db::set_protection_state(c, "p1", db::PROTECTION_PAUSED, PAUSED_REASON).unwrap();
        });
        let still = with_conn(&s.db, |c| resume(c, "p1", "admin"))
            .unwrap()
            .unwrap();
        assert_eq!(still.state, db::PROTECTION_PAUSED);
        assert_eq!(still.private_owner, "stranger");

        // The Admin gives the private item to a person: its backup goes with it,
        // the new owner can see it, and resuming it works.
        with_conn(&s.db, |c| {
            on_private_owner_changed(c, &s.src, "Docs", "stranger", "admin")
        });
        let given = row(&s, "p1");
        assert_eq!(given.private_owner, "admin");
        assert_eq!(given.created_by, "admin");
        assert!(visible_to(&given, &s.admin), "the new owner sees it");
        crate::private::set_owner(&s.src_root, "Docs", "admin").unwrap();
        let resumed = with_conn(&s.db, |c| resume(c, "p1", "admin"))
            .unwrap()
            .unwrap();
        assert_eq!(resumed.state, db::PROTECTION_ACTIVE);
    }

    #[test]
    fn already_running_backup_says_so() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        let _slot = RunSlot::take(&s.db, &id).unwrap();

        let r = run(&s.db, &id, NOW).unwrap();
        assert_eq!(
            r.problem.as_deref(),
            Some("This backup is already running. Its status updates when it finishes.")
        );
    }

    #[test]
    fn only_missing_folders_count_as_gone() {
        let missing = files::FilesError::Io(io::Error::from(ErrorKind::NotFound));
        let denied = files::FilesError::Io(io::Error::from(ErrorKind::PermissionDenied));
        assert!(is_not_found(&missing));
        assert!(!is_not_found(&denied));
    }

    #[test]
    fn case_only_names_match_on_case_blind_targets() {
        let blind = drive_store::FsLimits {
            case_insensitive: true,
            max_file: None,
            reserved_chars: false,
        };
        let exact = drive_store::FsLimits {
            case_insensitive: false,
            max_file: None,
            reserved_chars: false,
        };
        assert_eq!(name_key("Docs/A.txt", blind), name_key("docs/a.txt", blind));
        assert_ne!(name_key("Docs/A.txt", exact), name_key("docs/a.txt", exact));
    }

    #[test]
    fn clock_skips_a_long_gap_between_runs() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        write(&docs(&s).join("b.txt"), "two");
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();

        // Nobody could look for three hours; then b.txt is deleted.
        fs::remove_file(docs(&s).join("b.txt")).unwrap();
        let later = NOW + 3 * 60 * 60;
        run(&s.db, &id, later).unwrap();
        let m = manifest(&s, &id);
        assert_eq!(m.paused_secs, 3 * 60 * 60);
        assert_eq!(m.deleted.get("b.txt"), Some(&NOW));
    }

    #[test]
    fn manifest_records_the_source_drive() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();
        assert_eq!(manifest(&s, &id).source_drive_id, s.src);
    }

    #[test]
    fn manifest_gets_the_luna_id_once_cloud_setup_has_run() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();
        assert_eq!(manifest(&s, &id).luna_id, None);

        let luna_id = with_conn(&s.db, |c| {
            crate::backup::cloud::identity::load_or_create(c, NOW)
        })
        .unwrap()
        .luna_id;
        run(&s.db, &id, NOW + 60).unwrap();
        assert_eq!(manifest(&s, &id).luna_id, Some(luna_id));
    }

    #[test]
    fn unreadable_identity_keeps_the_manifest_luna_id() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        let luna_id = with_conn(&s.db, |c| {
            crate::backup::cloud::identity::load_or_create(c, NOW)
        })
        .unwrap()
        .luna_id;
        run(&s.db, &id, NOW).unwrap();
        assert_eq!(manifest(&s, &id).luna_id, Some(luna_id.clone()));

        // A damaged signing key makes identity::load fail.
        {
            let conn = s.db.lock().unwrap();
            crate::secrets::save_cloud_seed(&crate::secrets::root_for(&conn).unwrap(), &[1])
                .unwrap();
        }
        run(&s.db, &id, NOW + 60).unwrap();
        assert_eq!(manifest(&s, &id).luna_id, Some(luna_id));
    }

    #[test]
    fn a_missing_identity_keeps_the_manifest_luna_id() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        let luna_id = with_conn(&s.db, |c| {
            crate::backup::cloud::identity::load_or_create(c, NOW)
        })
        .unwrap()
        .luna_id;
        run(&s.db, &id, NOW).unwrap();
        assert_eq!(manifest(&s, &id).luna_id, Some(luna_id.clone()));

        // A lost system DB has no identity row at all.
        s.db.lock()
            .unwrap()
            .execute("DELETE FROM cloud_identity", [])
            .unwrap();
        run(&s.db, &id, NOW + 60).unwrap();
        assert_eq!(manifest(&s, &id).luna_id, Some(luna_id));
    }

    #[test]
    fn file_gone_before_the_copy_is_skipped() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        let r = row(&s, &id);
        let target = with_conn(&s.db, |c| connected(c, &s.tgt)).unwrap();
        let access = with_conn(&s.db, |c| {
            access_list::for_source(c, &r.source_drive, &r.source_path)
        })
        .unwrap();
        // gone.txt was in the walk but is no longer on disk.
        let walked = vec![
            scope::Entry {
                rel: "a.txt".into(),
                abs: docs(&s).join("a.txt"),
                size: 3,
                mtime: 0,
            },
            scope::Entry {
                rel: "gone.txt".into(),
                abs: docs(&s).join("gone.txt"),
                size: 3,
                mtime: 0,
            },
        ];
        let outcome = sync_target(
            &target,
            &r,
            "Photos",
            walked,
            &access,
            SyncOptions::default(),
            NOW,
        )
        .unwrap()
        .unwrap();
        assert_eq!(outcome.copied, 1);
        assert!(outcome.notes.is_empty());
    }

    #[test]
    fn name_clashes_and_big_files_become_notes() {
        // exFAT/FAT-style target: capitals don't count, and files over the
        // limit are left out. Tested on the planner directly because a real
        // drive's limits can't be steered from a test.
        fn entry(rel: &str, size: u64) -> scope::Entry {
            scope::Entry {
                rel: rel.into(),
                abs: PathBuf::from(format!("/src/{rel}")),
                size,
                mtime: 0,
            }
        }
        let limits = drive_store::FsLimits {
            case_insensitive: true,
            max_file: Some(100),
            reserved_chars: false,
        };
        let (out, notes, kept) = plan_names(
            vec![
                entry("B.txt", 1),
                entry("a.txt", 1),
                entry("A.txt", 1),
                entry("big.bin", 200),
            ],
            limits,
            "Backup",
        );
        let names: Vec<&str> = out.iter().map(|(rel, _)| rel.as_str()).collect();
        assert_eq!(names, vec!["A.txt", "B.txt", "a (2).txt"]);
        assert_eq!(kept, vec!["big.bin".to_string()]);
        assert_eq!(notes.len(), 2);
        assert!(notes[0].contains("saved as a (2).txt"));
        assert_eq!(
            notes[1],
            "big.bin is too big for Backup's format (largest 4 GB)."
        );
    }

    /// The target's connection with the given filesystem limits. The real
    /// limits of a temp folder can't be steered from a test.
    fn with_limits(s: &Setup, limits: drive_store::FsLimits) -> Target {
        Target {
            limits,
            ..with_conn(&s.db, |c| connected(c, &s.tgt)).unwrap()
        }
    }

    #[test]
    fn album_list_is_written_next_to_the_manifest() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        {
            let conn = drive_db::open(&s.src_root).unwrap();
            conn.execute(
                "INSERT INTO albums (id, owner_user_id, name, created_at) VALUES ('trip', 'admin', 'Trip', 100)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO album_items (album_id, drive_id, path, added_at) VALUES ('trip', ?1, 'Docs/a.txt', 1)",
                [&s.src],
            )
            .unwrap();
        }
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();
        let body =
            fs::read_to_string(store(&s, &id).root().join(albums_export::ALBUMS_FILE)).unwrap();
        assert!(body.contains("\"Trip\""), "{body}");
        assert!(body.contains("a.txt"), "{body}");
    }

    #[test]
    fn file_over_the_fat_limit_keeps_its_existing_copy() {
        let s = setup();
        let doc = docs(&s).join("a.txt");
        write(&doc, "one");
        let id = make_backup(&s);
        let r = row(&s, &id);
        let access = with_conn(&s.db, |c| {
            access_list::for_source(c, &r.source_drive, &r.source_path)
        })
        .unwrap();
        let roomy = with_limits(&s, drive_store::FsLimits::default());
        let walked = scope::walk(&docs(&s)).unwrap();
        sync_target(
            &roomy,
            &r,
            "Photos",
            walked,
            &access,
            SyncOptions::default(),
            NOW,
        )
        .unwrap()
        .unwrap();

        // The file grows past a 5-byte limit, like a FAT drive's file cap.
        write(&doc, "much longer than five bytes");
        let small = with_limits(
            &s,
            drive_store::FsLimits {
                case_insensitive: false,
                max_file: Some(5),
                reserved_chars: false,
            },
        );
        let walked = scope::walk(&docs(&s)).unwrap();
        let outcome = sync_target(
            &small,
            &r,
            "Photos",
            walked,
            &access,
            SyncOptions::default(),
            NOW,
        )
        .unwrap()
        .unwrap();
        assert!(
            outcome.notes.iter().any(|n| n.contains("a.txt")),
            "{:?}",
            outcome.notes
        );
        assert_eq!(
            fs::read_to_string(store(&s, &id).current_dir().join("a.txt")).unwrap(),
            "one"
        );
    }

    #[test]
    fn case_only_rename_keeps_the_file_in_current() {
        let s = setup();
        let doc = docs(&s).join("notes.txt");
        write(&doc, "one");
        let id = make_backup(&s);
        let r = row(&s, &id);
        let access = with_conn(&s.db, |c| {
            access_list::for_source(c, &r.source_drive, &r.source_path)
        })
        .unwrap();
        let ci = with_limits(
            &s,
            drive_store::FsLimits {
                case_insensitive: true,
                max_file: None,
                reserved_chars: false,
            },
        );
        let walked = scope::walk(&docs(&s)).unwrap();
        sync_target(
            &ci,
            &r,
            "Photos",
            walked,
            &access,
            SyncOptions::default(),
            NOW,
        )
        .unwrap()
        .unwrap();

        // Same name with different capitals, same content.
        fs::rename(&doc, docs(&s).join("Notes.txt")).unwrap();
        let walked = scope::walk(&docs(&s)).unwrap();
        sync_target(
            &ci,
            &r,
            "Photos",
            walked,
            &access,
            SyncOptions::default(),
            NOW,
        )
        .unwrap()
        .unwrap();

        let files = store(&s, &id).current_files().unwrap();
        assert_eq!(files.len(), 1, "{files:?}");
        assert_eq!(files[0].to_lowercase(), "notes.txt");
    }

    #[test]
    fn create_private_owner_backs_up_own_item() {
        let s = setup();
        make_private_docs(&s, "admin");
        let id = make_backup(&s);
        let r = row(&s, &id);
        assert_eq!(r.private_owner, "admin");
        let list: access_list::AccessList = serde_json::from_str(&r.access_json).unwrap();
        assert!(!list.admins, "a private backup never has Admins");
        assert_eq!(list.users, vec!["admin".to_string()]);
    }

    #[test]
    fn create_private_refuses_someone_other_than_the_owner() {
        let s = setup();
        {
            let conn = s.db.lock().unwrap();
            crate::db::insert_user(&conn, "ann", "ann", "Ann", "", "member").unwrap();
        }
        crate::private::create(&s.src_root, "Docs", "ann").unwrap();
        let conn = s.db.lock().unwrap();
        // The Admin has no Read on Ann's private item, so the Read check refuses
        // first. No Admin path reaches a private item it doesn't own.
        let err = create(&conn, &s.admin, &s.src, "Docs", &s.tgt).unwrap_err();
        assert_eq!(err.0, "You need Read access to this folder to back it up.");
    }

    #[test]
    fn owner_name_uses_display_name_for_the_owner_message() {
        let s = setup();
        let conn = s.db.lock().unwrap();
        crate::db::insert_user(&conn, "ann", "ann", "Ann", "", "member").unwrap();
        // The "Only <name> can back up this item." message is built from this.
        assert_eq!(owner_name(&conn, "ann"), "Ann");
        assert_eq!(owner_name(&conn, "missing-id"), "missing-id");
    }

    #[test]
    fn create_allows_folder_inside_own_private_item() {
        let s = setup();
        let disk = make_private_docs(&s, "admin");
        fs::create_dir_all(disk.join("Sub")).unwrap();
        let conn = s.db.lock().unwrap();
        let r = create(&conn, &s.admin, &s.src, "Docs/Sub", &s.tgt).unwrap();
        assert_eq!(r.private_owner, "admin");
        let list: access_list::AccessList = serde_json::from_str(&r.access_json).unwrap();
        assert!(!list.admins, "a private backup never has Admins");
    }

    #[test]
    fn a_private_folder_inside_a_private_item_runs_beside_the_items_backup() {
        let s = setup();
        let disk = make_private_docs(&s, "admin");
        write(&disk.join("Sub/a.txt"), "hello");
        let (item, inner) = {
            let conn = s.db.lock().unwrap();
            let item = create(&conn, &s.admin, &s.src, "Docs", &s.tgt).unwrap().id;
            let inner = create(&conn, &s.admin, &s.src, "Docs/Sub", &s.tgt)
                .unwrap()
                .id;
            (item, inner)
        };
        // The item's backup finishes first; the folder inside it is still its own backup.
        assert_eq!(run(&s.db, &item, NOW).unwrap().problem, None);
        let outcome = run(&s.db, &inner, NOW).unwrap();
        assert_eq!(outcome.problem, None);
        assert_eq!(outcome.copied, 1);
        let conn = s.db.lock().unwrap();
        let row = db::get_protection(&conn, &inner).unwrap().unwrap();
        assert!(db::covering_protection(&conn, &row).unwrap().is_none());
        assert_eq!(row.private_owner, "admin");
    }

    #[test]
    fn create_refuses_folder_inside_someone_elses_private_item() {
        let s = setup();
        {
            let conn = s.db.lock().unwrap();
            crate::db::insert_user(&conn, "ann", "ann", "Ann", "", "member").unwrap();
        }
        crate::private::create(&s.src_root, "Docs", "ann").unwrap();
        let conn = s.db.lock().unwrap();
        let err = create(&conn, &s.admin, &s.src, "Docs/Sub", &s.tgt).unwrap_err();
        assert_eq!(err.0, "You need Read access to this folder to back it up.");
    }

    #[test]
    fn run_copies_a_folder_inside_a_private_item() {
        let s = setup();
        let disk = make_private_docs(&s, "admin");
        write(&disk.join("top.txt"), "top");
        write(&disk.join("Sub/a.txt"), "hello");
        let id = {
            let conn = s.db.lock().unwrap();
            create(&conn, &s.admin, &s.src, "Docs/Sub", &s.tgt)
                .unwrap()
                .id
        };
        let outcome = run(&s.db, &id, NOW).unwrap();
        assert_eq!(outcome.problem, None);
        assert_eq!(outcome.copied, 1);
        assert_eq!(manifest(&s, &id).private_owner.as_deref(), Some("admin"));
        assert_eq!(
            fs::read_to_string(store(&s, &id).current_dir().join("a.txt")).unwrap(),
            "hello"
        );
    }

    #[test]
    fn a_parent_backup_takes_over_its_child_and_gives_it_back() {
        let s = setup();
        write(&docs(&s).join("Sub/a.txt"), "hello");
        let (child, parent) = {
            let conn = s.db.lock().unwrap();
            let child = create(&conn, &s.admin, &s.src, "Docs/Sub", &s.tgt)
                .unwrap()
                .id;
            let parent = create(&conn, &s.admin, &s.src, "Docs", &s.tgt).unwrap().id;
            (child, parent)
        };
        // Until the parent has finished its first copy, the child is still the live copy.
        assert_eq!(run(&s.db, &child, NOW).unwrap().problem, None);
        assert_eq!(run(&s.db, &parent, NOW).unwrap().problem, None);
        let covered = run(&s.db, &child, NOW).unwrap();
        assert_eq!(
            covered.problem.as_deref(),
            Some("Included in the backup of \"Docs\".")
        );
        // The parent goes away: the child runs again.
        {
            let conn = s.db.lock().unwrap();
            let row = db::get_protection(&conn, &parent).unwrap().unwrap();
            delete(&s.db, &conn, &row).unwrap();
        }
        assert_eq!(run(&s.db, &child, NOW).unwrap().problem, None);
    }

    #[test]
    fn a_stopped_parent_does_not_cover_its_child() {
        let s = setup();
        write(&docs(&s).join("Sub/a.txt"), "hello");
        let (child, parent) = {
            let conn = s.db.lock().unwrap();
            let child = create(&conn, &s.admin, &s.src, "Docs/Sub", &s.tgt)
                .unwrap()
                .id;
            let parent = create(&conn, &s.admin, &s.src, "Docs", &s.tgt).unwrap().id;
            (child, parent)
        };
        run(&s.db, &parent, NOW).unwrap();
        {
            let conn = s.db.lock().unwrap();
            db::set_protection_state(
                &conn,
                &parent,
                db::PROTECTION_STOPPED,
                "You stopped this backup.",
            )
            .unwrap();
        }
        assert_eq!(run(&s.db, &child, NOW).unwrap().problem, None);
    }

    #[test]
    fn create_refuses_a_folder_a_parent_backup_already_holds() {
        let s = setup();
        write(&docs(&s).join("Sub/a.txt"), "hello");
        let parent = {
            let conn = s.db.lock().unwrap();
            create(&conn, &s.admin, &s.src, "Docs", &s.tgt).unwrap().id
        };
        run(&s.db, &parent, NOW).unwrap();
        let conn = s.db.lock().unwrap();
        let err = create(&conn, &s.admin, &s.src, "Docs/Sub", &s.tgt).unwrap_err();
        assert_eq!(err.0, "Included in the backup of \"Docs\".");
    }

    #[test]
    fn a_shared_parent_does_not_cover_a_private_item_inside_it() {
        let s = setup();
        make_private_docs(&s, "admin");
        let (item, parent) = {
            let conn = s.db.lock().unwrap();
            let item = create(&conn, &s.admin, &s.src, "Docs", &s.tgt).unwrap().id;
            let parent = create(&conn, &s.admin, &s.src, "", &s.tgt).unwrap().id;
            (item, parent)
        };
        run(&s.db, &parent, NOW).unwrap();
        let conn = s.db.lock().unwrap();
        let row = db::get_protection(&conn, &item).unwrap().unwrap();
        assert!(db::covering_protection(&conn, &row).unwrap().is_none());
    }

    #[test]
    fn run_writes_private_owner_into_manifest() {
        let s = setup();
        let disk = make_private_docs(&s, "admin");
        write(&disk.join("a.txt"), "hello");
        write(&disk.join("sub/b.txt"), "world");
        let id = make_backup(&s);
        let outcome = run(&s.db, &id, NOW).unwrap();
        assert_eq!(manifest(&s, &id).private_owner.as_deref(), Some("admin"));
        // The item lives under a `.luna-` disk name; its own files must still be copied.
        assert_eq!(outcome.copied, 2);
        let copy = |rel: &str| fs::read_to_string(store(&s, &id).current_dir().join(rel)).unwrap();
        assert_eq!(copy("a.txt"), "hello");
        assert_eq!(copy("sub/b.txt"), "world");
    }

    #[test]
    fn run_shared_folder_has_no_private_owner_in_manifest() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "hello");
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();
        assert_eq!(manifest(&s, &id).private_owner, None);
    }

    #[test]
    fn someone_else_is_refused_with_the_owner_name() {
        let s = setup();
        crate::private::create(&s.src_root, "Docs", "ann").unwrap();
        {
            let conn = s.db.lock().unwrap();
            db::insert_user(&conn, "ann", "ann", "Ann", "", "member").unwrap();
            db::insert_user(&conn, "member", "member", "Member", "", "member").unwrap();
            // Read on the private folder and Write on the backup drive, so
            // only the owner check can refuse.
            db::insert_access_member(
                &conn,
                &db::AccessMemberRow {
                    id: "grant-view".into(),
                    subject_kind: crate::access::KIND_PATH.into(),
                    drive_id: s.src.clone(),
                    path: "Docs".into(),
                    album_id: String::new(),
                    user_id: "member".into(),
                    caps: crate::access::CAP_VIEW,
                    created_by: "admin".into(),
                },
            )
            .unwrap();
            db::insert_access_member(
                &conn,
                &db::AccessMemberRow {
                    id: "grant-edit".into(),
                    subject_kind: crate::access::KIND_PATH.into(),
                    drive_id: s.tgt.clone(),
                    path: String::new(),
                    album_id: String::new(),
                    user_id: "member".into(),
                    caps: crate::access::CAP_EDIT,
                    created_by: "admin".into(),
                },
            )
            .unwrap();
        }
        let member = CurrentUser {
            id: "member".into(),
            username: "member".into(),
            role: "member".into(),
        };
        let conn = s.db.lock().unwrap();
        let err = create(&conn, &member, &s.src, "Docs", &s.tgt).unwrap_err();
        assert_eq!(err.0, "Only Ann can back up this item.");
    }

    #[test]
    fn private_backup_keeps_admins_off_after_a_run() {
        let s = setup();
        let disk = make_private_docs(&s, "admin");
        write(&disk.join("a.txt"), "one");
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();
        let r = row(&s, &id);
        let list: access_list::AccessList = serde_json::from_str(&r.access_json).unwrap();
        assert!(!list.admins, "a private backup never has Admins");
        assert_eq!(list.users, vec!["admin".to_string()]);
        assert!(!manifest(&s, &id).access.admins);
    }

    #[test]
    fn shared_backup_has_no_private_entries() {
        let s = setup();
        write(&docs(&s).join("a.txt"), "one");
        let id = make_backup(&s);
        run(&s.db, &id, NOW).unwrap();
        let r = row(&s, &id);
        assert_eq!(r.private_owner, "");
        let list: access_list::AccessList = serde_json::from_str(&r.access_json).unwrap();
        assert!(list.admins, "a shared backup keeps Admins");
        assert_eq!(manifest(&s, &id).private_owner, None);
        let files = store(&s, &id).current_files().unwrap();
        assert_eq!(files, vec!["a.txt".to_string()]);
        assert!(files.iter().all(|f| !f.contains(".luna-")), "{files:?}");
    }
}

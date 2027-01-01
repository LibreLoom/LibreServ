//! Drive lifecycle service: inspect -> adopt -> eject / remove.
//!
//! Invariants:
//! - Inspection never writes to the drive except a brief writability probe
//!   (create + delete one temp file) so the UI can refuse Add when both
//!   reading and writing are not available.
//! - Adoption probes writability, picks a unique `.luna-<uuid>` prefix that
//!   cannot collide with files already on the drive, writes exactly one
//!   `.luna-<uuid>.sqlite3` marker, then a DB row. The marker is written
//!   before the DB row so a failed marker write never leaves a
//!   registered-but-unmarked drive. If the DB insert fails after the marker
//!   is written, the marker is removed.
//! - Luna only unmounts mount points it created, except USB/removable sticks
//!   that the OS mounted read-only (iso9660 installer media, or an automount
//!   left `ro`). Those are remounted read-write.
//! - Adopt never erases or formats. A drive that has no filesystem Luna can
//!   use is reported as needing setup, and a raw LUKS container as encrypted:
//!   it is added by unlocking the physical drive with its password (proving its
//!   identity from the marker inside the open container).
//!   Erasing a drive is a separate, explicit flow with exactly one
//!   implementation: [`format`] (see `docs/drive-format/plan.md`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use luna_core::marker::{Marker, remove_marker};
use luna_core::scan::scan_top_level;
use rusqlite::Connection;
use uuid::Uuid;

use crate::db;
use crate::drives::detect::DetectedDrive;
use crate::drives::fsprobe::{
    FsProbe, MountChoice, is_intrinsically_read_only, is_luks_type, is_writable_type,
    pick_mount_source,
};
use crate::drives::mount::Mounter;

/// Why a drive can't be written to when adding it: a drive Luna checked and
/// couldn't repair says so; anything else is the lock-switch message.
fn write_rejected_message(mount_point: &Path) -> String {
    if crate::drives::fsck::is_unrepaired(mount_point) {
        "Luna found problems on this drive that it couldn't fix. Check it on a Windows or Mac computer, then try again.".into()
    } else {
        WRITE_REJECTED_MESSAGE.into()
    }
}

/// A blank, damaged, foreign-format or installer-media drive: Luna can't use it as it is.
pub const NEEDS_SETUP_MESSAGE: &str = "Erase it first, which removes everything on it.";
/// A raw LUKS container has no filesystem Luna can mount until its password opens it.
pub const ENCRYPTED_MESSAGE: &str =
    "This drive is encrypted and locked. Unlock it with its password to add it.";
pub const WRITE_REJECTED_MESSAGE: &str = "This drive will not accept new files right now. If it has a lock switch, slide it to unlock, then try again.";

/// A removable drive with no filesystem Luna recognises (blank, damaged, or
/// another system's format) that nothing has mounted.
fn is_unrecognized(device: &DetectedDrive, choice: &MountChoice) -> bool {
    choice.fs_type.is_empty() && device.mount_point.is_none() && (device.removable || device.usb)
}

#[derive(Debug, Clone)]
pub struct Inspection {
    pub device: String,
    pub model: String,
    pub fs_type: Option<String>,
    pub mount_point: PathBuf,
    pub mounted_by_luna: bool,
    pub summary: luna_core::scan::TopLevelSummary,
    pub has_marker: bool,
    /// Luna can't use this drive as it is: blank, damaged, another system's
    /// format, or installer media. Setting such drives up is not available.
    pub needs_setup: bool,
    /// True when Luna could list the top of the drive.
    pub readable: bool,
    /// True when a safe create/write/delete probe succeeded.
    pub writable: bool,
    /// The drive holds a LUKS container: its files are behind a password.
    pub encrypted: bool,
}

/// A passive look at a detected drive: what's on it, without writing to it.
#[derive(Debug, Clone)]
pub struct Peek {
    pub fs_type: Option<String>,
    /// False when Luna couldn't open the drive (blank, unformatted, damaged,
    /// a format Linux can't read, or an encrypted drive's files are behind its
    /// password).
    pub readable: bool,
    pub has_marker: bool,
    /// Luna can't use this drive as it is (see [`Inspection::needs_setup`]).
    pub needs_setup: bool,
    /// The drive holds a LUKS container: its files are behind a password.
    pub encrypted: bool,
    pub summary: luna_core::scan::TopLevelSummary,
}

/// A DB row update `reconcile_scan` decided on; applied later by
/// `reconcile_apply` so scan-time I/O never needs the connection.
pub enum ReconcileWrite {
    State {
        id: String,
        state: String,
    },
    Placement {
        id: String,
        device: String,
        state: String,
    },
}

/// What a reconcile scan decided: row writes to apply and drives that came
/// back mounted (ids resolved to fresh paths in `reconcile_apply`).
#[derive(Default)]
pub struct ReconcilePlan {
    writes: Vec<ReconcileWrite>,
    remount_ids: Vec<String>,
    /// Encrypted drives whose container is not open and mounted: recorded as
    /// disconnected (same state as unplugged).
    disconnect_ids: Vec<String>,
}

impl ReconcilePlan {
    fn set_state(&mut self, id: &str, state: &str) {
        self.writes.push(ReconcileWrite::State {
            id: id.to_string(),
            state: state.to_string(),
        });
    }

    fn set_placement(&mut self, id: &str, device: &str, state: &str) {
        self.writes.push(ReconcileWrite::Placement {
            id: id.to_string(),
            device: device.to_string(),
            state: state.to_string(),
        });
    }
}

/// Marker ids per `(kernel name, diskseq)` of an unmounted stick.
type MarkerMemo = HashMap<(String, u64), Vec<String>>;

#[derive(Clone)]
pub struct DriveManager {
    mounter: Arc<dyn Mounter>,
    probe: Arc<dyn FsProbe>,
    /// The one `cryptsetup` wrapper (real, or a mock in tests).
    luks: Arc<dyn crate::drives::crypt::luks::Luks>,
    foreign_base: PathBuf,
    adopted_base: PathBuf,
    /// Serializes the temporary look-inside mounts (peek, inspect) so two
    /// of them never fight over one foreign mount point.
    look_lock: Arc<std::sync::Mutex<()>>,
    /// Drives being ejected or removed right now. Background scans leave
    /// them alone, so one mid-eject is never mounted again or re-marked.
    closing: Arc<std::sync::Mutex<std::collections::HashSet<String>>>,
    /// Marker ids read from unmounted sticks, keyed by `(kernel name, diskseq)`. A stick
    /// that is not mounted only gets a brief read-only mount when its key is not here yet,
    /// so a background scan does not mount the same stick every few seconds. Cleared by
    /// every call that adopts, inspects, peeks, writes, ejects, releases or removes a drive.
    marker_memo: Arc<std::sync::Mutex<MarkerMemo>>,
    /// Kernel names of disks a format is erasing right now. Background scans
    /// must not mount or probe them: a read-only mount in the middle of a wipe
    /// would pin the old partition table and could even resurrect the old
    /// filesystem.
    formatting_devices: Arc<std::sync::Mutex<std::collections::HashSet<String>>>,
    /// Per drive, the time of the last write probe that passed. See
    /// [`Self::health_probe`].
    write_probes: Arc<std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>>,
    /// Consecutive polls where an open encrypted drive's mount could not be
    /// checked at all (a stalled link or an unreadable mount table). One bad
    /// check must not disconnect a live drive.
    unclear_encrypted: Arc<std::sync::Mutex<HashMap<String, usize>>>,
}

/// A healthy drive's health check writes a probe file only this often; in
/// between it reads the mount's read-only flag, so an idle USB disk is not
/// spun up (and lunad not woken for the write) every 15 minutes. Real writes
/// already prove writability: a failed write marks the drive read-only, so
/// writes happening since the last probe do not force an extra probe.
pub const WRITE_PROBE_EVERY: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// How many consecutive unclear mount checks an open encrypted drive endures
/// before reconcile records it disconnected. With the 15 s drive poll this is
/// about 45 s: long enough to ride out a link stall, short enough to settle a
/// drive that really has stopped answering.
pub const ENCRYPTED_UNCLEAR_LIMIT: usize = 3;

/// Keeps a disk out of background probing until dropped. See
/// [`DriveManager::begin_formatting_device`].
pub struct FormattingDeviceGuard {
    devices: Arc<std::sync::Mutex<std::collections::HashSet<String>>>,
    name: String,
}

impl Drop for FormattingDeviceGuard {
    fn drop(&mut self) {
        self.devices
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.name);
    }
}

/// Keeps a drive out of background reconciliation until dropped.
pub struct ClosingGuard {
    closing: Arc<std::sync::Mutex<std::collections::HashSet<String>>>,
    id: String,
}

impl Drop for ClosingGuard {
    fn drop(&mut self) {
        self.closing
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.id);
    }
}

impl DriveManager {
    pub fn new(mounter: Arc<dyn Mounter>, data_dir: &Path) -> Self {
        Self::new_with_probe(
            mounter,
            data_dir,
            Arc::new(crate::drives::fsprobe::CommandFsProbe),
        )
    }

    pub fn new_with_probe(
        mounter: Arc<dyn Mounter>,
        data_dir: &Path,
        probe: Arc<dyn FsProbe>,
    ) -> Self {
        Self {
            mounter,
            probe,
            luks: Arc::new(crate::drives::crypt::luks::CommandLuks),
            foreign_base: data_dir.join("mounts/foreign"),
            adopted_base: data_dir.join("mounts/drives"),
            look_lock: Arc::new(std::sync::Mutex::new(())),
            closing: Arc::default(),
            marker_memo: Arc::default(),
            formatting_devices: Arc::default(),
            write_probes: Arc::default(),
            unclear_encrypted: Arc::default(),
        }
    }

    pub fn mounter(&self) -> &dyn Mounter {
        self.mounter.as_ref()
    }

    pub fn probe(&self) -> &dyn FsProbe {
        self.probe.as_ref()
    }

    pub fn luks(&self) -> &dyn crate::drives::crypt::luks::Luks {
        self.luks.as_ref()
    }

    /// Swap in a test double for the LUKS commands.
    pub fn with_luks(mut self, luks: Arc<dyn crate::drives::crypt::luks::Luks>) -> Self {
        self.luks = luks;
        self
    }

    /// Drop every remembered marker id. Called whenever a drive is changed on purpose.
    pub(crate) fn forget_marker_memo(&self) {
        self.marker_memo
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        // Photo/thumbnail layout shares the same marker identity. Clearing
        // only the manager's memo would leave the photo cache believing an
        // ejected or reformatted drive still has its old prefix.
        layout::forget_all_cached();
    }

    /// Mark a drive as being ejected or removed until the guard is dropped.
    pub fn begin_closing(&self, id: &str) -> ClosingGuard {
        self.closing
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.to_string());
        ClosingGuard {
            closing: self.closing.clone(),
            id: id.to_string(),
        }
    }

    /// Mark a disk as being erased until the guard is dropped. Reconcile and the
    /// boot-time recovery scan leave it alone (they see no markers on it), so
    /// nothing mounts it under the format. Unlike filtering the disk out of
    /// `detected`, a registered drive on it is not marked `missing`.
    pub fn begin_formatting_device(&self, name: &str) -> FormattingDeviceGuard {
        self.formatting_devices
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(name.to_string());
        FormattingDeviceGuard {
            devices: self.formatting_devices.clone(),
            name: name.to_string(),
        }
    }

    pub fn is_formatting_device(&self, name: &str) -> bool {
        self.formatting_devices
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(name)
    }

    /// The lock every temporary look-inside mount takes, so two of them never
    /// fight over one mount point.
    pub(crate) fn look_guard(&self) -> std::sync::MutexGuard<'_, ()> {
        self.look_lock.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Where a partition is briefly mounted read-only to show what is on it
    /// before it is erased.
    pub(crate) fn format_look_point(&self, partition: &str) -> PathBuf {
        self.foreign_base
            .join(format!("fmt-{}", sanitize(partition)))
    }

    fn is_closing(&self, id: &str) -> bool {
        self.closing
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(id)
    }

    /// Look at a detected device. Mounts it read-only only when it is not
    /// already mounted anywhere, then briefly probes whether writing works.
    pub fn inspect(&self, device: &DetectedDrive) -> anyhow::Result<Inspection> {
        self.forget_marker_memo();
        let _look = self.look_lock.lock().unwrap_or_else(|e| e.into_inner());
        let choice = self.choice_for(device);
        // A raw LUKS container has no filesystem to mount until its password
        // opens it; unlock-and-add is how it gets looked inside. Never try a
        // read-only mount of `/dev/sdX1` here.
        if is_luks_type(&choice.fs_type) {
            return Ok(Inspection {
                device: device.name.clone(),
                model: device.model.clone(),
                fs_type: Some(choice.fs_type.clone()),
                mount_point: PathBuf::new(),
                mounted_by_luna: false,
                summary: Default::default(),
                has_marker: false,
                needs_setup: false,
                readable: false,
                writable: false,
                encrypted: true,
            });
        }
        let (mount_point, mounted_by_luna) = if let Some(existing) = &device.mount_point {
            (PathBuf::from(existing), false)
        } else {
            let target = self.foreign_mount_point(&device.name);
            let mounted = self
                .mounter
                .mount_typed(
                    &device_path(&choice.name),
                    &target,
                    true,
                    fs_opt(&choice.fs_type),
                )
                .map(|_| ());
            if let Err(e) = mounted {
                tracing::warn!(
                    device = %device.name,
                    fs = %choice.fs_type,
                    source = %choice.name,
                    error = %e,
                    "could not mount drive to look inside"
                );
                if is_unrecognized(device, &choice) {
                    // No filesystem Luna knows: a new stick, a damaged one, or
                    // another system's format. Luna can't set it up yet.
                    return Ok(Inspection {
                        device: device.name.clone(),
                        model: device.model.clone(),
                        fs_type: None,
                        mount_point: PathBuf::new(),
                        mounted_by_luna: false,
                        summary: Default::default(),
                        has_marker: false,
                        needs_setup: true,
                        readable: true,
                        writable: false,
                        encrypted: false,
                    });
                }
                return Err(anyhow::anyhow!("Could not look at this drive safely. {e}"));
            }
            (target, true)
        };

        let marker = luna_core::marker::read_marker(&mount_point).ok().flatten();
        let has_marker = marker.is_some();
        let summary = scan_top_level(&mount_point);
        // A successful inspect means we could open the mount; treat scan
        // failures (permission on individual entries) as still readable.
        let readable = true;

        // Inspection never changes foreign mounts: a read-only mount that
        // Luna didn't make is reported as not writable instead of being
        // remounted RW under the owner. The RW remount only happens at
        // adopt (remount_adopt_rw). Luna's own temp look-inside mount is
        // fair game — it flips right back to RO.
        let writable = if choice.needs_setup {
            false
        } else if mounted_by_luna && fsck::is_dirty(&device_path(&choice.name)) {
            // A dirty exFAT volume isn't flipped to read-write for the probe:
            // only a mount that checks it first may do that. Adding it
            // checks it, and a drive that can't be repaired fails there.
            true
        } else if mounted_by_luna {
            self.probe_writability(&mount_point, true)
        } else if device.mount_readonly {
            false
        } else {
            probe_writable(&mount_point).is_ok()
        };

        Ok(Inspection {
            device: device.name.clone(),
            model: device.model.clone(),
            fs_type: if choice.fs_type.is_empty() {
                device.fs_type.clone()
            } else {
                Some(choice.fs_type.clone())
            },
            mount_point,
            mounted_by_luna,
            summary,
            has_marker,
            needs_setup: choice.needs_setup,
            readable,
            writable,
            encrypted: false,
        })
    }

    /// Look inside a detected drive without changing anything: no write
    /// probe, no marker, and a mount Luna makes itself is read-only and
    /// dropped again before returning.
    pub fn peek(&self, device: &DetectedDrive) -> Peek {
        self.forget_marker_memo();
        let _look = self.look_lock.lock().unwrap_or_else(|e| e.into_inner());
        let choice = self.choice_for(device);
        let fs_type = if choice.fs_type.is_empty() {
            device.fs_type.clone()
        } else {
            Some(choice.fs_type.clone())
        };
        // Say the drive is protected rather than trying a read-only mount of
        // the raw LUKS partition, which would fail like a damaged drive.
        if is_luks_type(&choice.fs_type) {
            return Peek {
                fs_type,
                readable: false,
                has_marker: false,
                needs_setup: false,
                encrypted: true,
                summary: Default::default(),
            };
        }
        let look = |root: &Path| {
            (
                scan_top_level(root),
                luna_core::marker::read_marker(root)
                    .ok()
                    .flatten()
                    .is_some(),
            )
        };
        let seen = match &device.mount_point {
            Some(existing) => Some(look(Path::new(existing))),
            None => self.with_temp_ro_mount(device, look),
        };
        match seen {
            Some((summary, has_marker)) => Peek {
                fs_type,
                readable: true,
                has_marker,
                needs_setup: choice.needs_setup,
                encrypted: false,
                summary,
            },
            None => Peek {
                fs_type,
                readable: false,
                has_marker: false,
                needs_setup: choice.needs_setup || is_unrecognized(device, &choice),
                encrypted: false,
                summary: Default::default(),
            },
        }
    }

    /// Remount briefly as read-write when needed, run the create/delete probe,
    /// then restore read-only when we remounted.
    fn probe_writability(&self, mount_point: &Path, currently_ro: bool) -> bool {
        if currently_ro {
            if self.mounter.remount(mount_point, false).is_err() {
                return false;
            }
            let ok = probe_writable(mount_point).is_ok();
            let _ = self.mounter.remount(mount_point, true);
            ok
        } else {
            probe_writable(mount_point).is_ok()
        }
    }

    /// Repair an exFAT drive left dirty before [`Self::adopt`] mounts it, so
    /// the repair runs before the caller takes the database lock rather than
    /// under it. Luna's own read-only look-inside mount (left by inspect) is
    /// dropped first: a volume is never checked while mounted. A mount Luna
    /// didn't make is left alone.
    pub fn check_before_adopt(&self, device: &DetectedDrive) {
        if let Some(existing) = &device.mount_point {
            let existing = Path::new(existing);
            if existing != self.foreign_mount_point(&device.name)
                || self.mounter.unmount(existing).is_err()
            {
                return;
            }
        }
        let choice = self.choice_for(device);
        if choice.name.is_empty() || is_luks_type(&choice.fs_type) {
            return;
        }
        fsck::precheck(&fsck::CommandExfatTools, &device_path(&choice.name));
    }

    /// Adopt a drive as-is: ensure a writable mount, write the marker, then
    /// record it. On any failure before the DB row, the drive is untouched.
    /// Luna never erases or formats a drive here.
    pub fn adopt(
        &self,
        conn: &Connection,
        device: &DetectedDrive,
        label: &str,
    ) -> anyhow::Result<db::DriveRow> {
        self.forget_marker_memo();
        if label.trim().is_empty() {
            anyhow::bail!("Give the drive a name first.");
        }
        let label = label.trim();
        let id = Uuid::new_v4().to_string();

        // Defense-in-depth: never adopt the live OS disk or anything mounted
        // at the system root. Detection normally filters these out, but this
        // guard makes it impossible to adopt them even if a caller bypasses it.
        // Every mounted partition of the disk counts — detection reports only
        // one mount per drive, and a system path on any sibling partition
        // means this is the OS's own disk.
        if device.mount_point.as_deref() == Some("/")
            || mounted_points_for_disk(&device.name)
                .iter()
                .any(|p| self.is_system_mount(p))
        {
            anyhow::bail!(
                "That's the system disk Luna runs from, so Luna won't use it for your files."
            );
        }

        let choice = self.choice_for(device);
        if is_luks_type(&choice.fs_type) {
            anyhow::bail!("{ENCRYPTED_MESSAGE}");
        }
        if choice.needs_setup || is_unrecognized(device, &choice) {
            anyhow::bail!("{NEEDS_SETUP_MESSAGE}");
        }
        let foreign_target = self.foreign_mount_point(&device.name);
        if foreign_target.exists() {
            let _ = self.mounter.unmount(&foreign_target);
            let _ = std::fs::remove_dir(&foreign_target);
        }

        let (mut mount_point, mut mounted_by_luna) =
            self.initial_adopt_mount(device, &choice, &id)?;

        // Writing must work before Luna claims the drive. On failure, silently
        // unmount + remount read-write once, then probe again.
        if probe_writable(&mount_point).is_err() {
            match self.remount_adopt_rw(device, &choice, &id, &mount_point, mounted_by_luna) {
                Ok((new_mp, new_by_luna)) => {
                    mount_point = new_mp;
                    mounted_by_luna = new_by_luna;
                }
                Err(_) => {
                    self.cleanup_adopt_mount(&mount_point, mounted_by_luna);
                    anyhow::bail!("{}", write_rejected_message(&mount_point));
                }
            }
            if probe_writable(&mount_point).is_err() {
                self.cleanup_adopt_mount(&mount_point, mounted_by_luna);
                anyhow::bail!("{}", write_rejected_message(&mount_point));
            }
        }

        let recorded_fs = if choice.fs_type.is_empty() {
            device.fs_type.as_deref().unwrap_or("")
        } else {
            choice.fs_type.as_str()
        };

        // Every file and folder Luna creates on this drive shares one
        // `.luna-<uuid>` prefix, picked so it can never collide with files
        // already there. A drive that already carries a marker (re-adopt, or
        // shared between Lunas) reuses its existing prefix. So does a drive whose
        // marker is gone (a factory reset removes it) but that still holds this
        // prefix's backups, trash or private items: a fresh prefix would orphan
        // the backup copies, because the backups folder is named after it.
        let prefix = match luna_core::marker::read_markers(&mount_point)
            .ok()
            .and_then(|all| all.into_iter().next().map(|(p, _)| p))
        {
            Some(existing) => existing,
            None => match crate::drives::drive_db::prefix_in_use(&mount_point)
                .map(Ok)
                .unwrap_or_else(|| luna_core::marker::pick_prefix(&mount_point))
            {
                Ok(p) => p,
                Err(e) => {
                    self.cleanup_adopt_mount(&mount_point, mounted_by_luna);
                    return Err(anyhow::anyhow!(
                        "Luna could not mark this drive as its own. {e}"
                    ));
                }
            },
        };

        // Marker first, then DB. Never leave a DB row without a marker.
        let marker = Marker::new(id.clone(), label);
        if let Err(e) = crate::drives::drive_db::create(&mount_point, &marker, &prefix) {
            if is_erofs(&e) {
                // Stick flipped read-only under us — same silent remount retry.
                match self.remount_adopt_rw(device, &choice, &id, &mount_point, mounted_by_luna) {
                    Ok((new_mp, new_by_luna)) => {
                        mount_point = new_mp;
                        mounted_by_luna = new_by_luna;
                        if let Err(e2) =
                            crate::drives::drive_db::create(&mount_point, &marker, &prefix)
                        {
                            self.cleanup_adopt_mount(&mount_point, mounted_by_luna);
                            if is_erofs(&e2) {
                                return Err(anyhow::anyhow!("{WRITE_REJECTED_MESSAGE}"));
                            }
                            return Err(anyhow::anyhow!(
                                "Luna could not mark this drive as its own. {e2}"
                            ));
                        }
                    }
                    Err(_) => {
                        self.cleanup_adopt_mount(&mount_point, mounted_by_luna);
                        return Err(anyhow::anyhow!("{WRITE_REJECTED_MESSAGE}"));
                    }
                }
            } else {
                self.cleanup_adopt_mount(&mount_point, mounted_by_luna);
                return Err(anyhow::anyhow!(
                    "Luna could not mark this drive as its own. {e}"
                ));
            }
        }

        crate::drives::drive_db::close_drive(&mount_point);
        if let Err(e) = db::upsert_drive(
            conn,
            &id,
            label,
            "as_is",
            recorded_fs,
            &device.name,
            mount_point.to_str().unwrap_or(""),
        ) {
            let _ = remove_marker(&mount_point, &id);
            self.cleanup_adopt_mount(&mount_point, mounted_by_luna);
            return Err(anyhow::anyhow!("Could not add this drive. {e}"));
        }

        // Backups this drive holds (a drive from another Luna, or one whose Luna
        // was reset) come back now, paused, not at the next restart.
        let added = db::get_drive(conn, &id)?
            .ok_or_else(|| anyhow::anyhow!("Drive was added but could not be read back."))?;
        crate::backup::drive_backup::rebuild_for_drive(conn, &added);
        // A drive Luna had to check while adding it tells everyone who can see
        // it, once. A notice must never fail the add.
        if let Err(e) =
            crate::notices::publish_drive_repair(conn, &id, mount_point.to_str().unwrap_or(""))
        {
            tracing::warn!(drive = %id, error = %e, "could not record the drive repair notice");
        }
        Ok(added)
    }

    /// First mount for adopt: prefer an existing OS mount, else mount RW at a
    /// Luna-owned path. Does not yet guarantee writability.
    fn initial_adopt_mount(
        &self,
        device: &DetectedDrive,
        choice: &MountChoice,
        id: &str,
    ) -> anyhow::Result<(PathBuf, bool)> {
        match &device.mount_point {
            Some(existing) if !self.is_ours(Path::new(existing)) => {
                let existing = PathBuf::from(existing);
                if self.is_system_mount(&existing) {
                    anyhow::bail!(
                        "That's the system disk Luna runs from, so Luna won't use it for your files."
                    );
                }
                if device.mount_readonly {
                    let _ = self.mounter.remount(&existing, false);
                }
                Ok((existing, false))
            }
            _ => {
                let target = self.adopted_mount_point(id);
                self.mounter
                    .mount_typed(
                        &device_path(&choice.name),
                        &target,
                        false,
                        fs_opt(&choice.fs_type),
                    )
                    .map_err(|e| anyhow::anyhow!("Could not add this drive. {e}"))?;
                Ok((target, true))
            }
        }
    }

    /// Silent recover: drop the current mount and remount the stick read-write
    /// at a Luna-owned path so adoption can write the marker.
    fn remount_adopt_rw(
        &self,
        device: &DetectedDrive,
        choice: &MountChoice,
        id: &str,
        current: &Path,
        mounted_by_luna: bool,
    ) -> anyhow::Result<(PathBuf, bool)> {
        crate::drives::drive_db::close_drive(current);
        let _ = self.mounter.unmount(current);
        if mounted_by_luna {
            let _ = std::fs::remove_dir(current);
        }
        // Also drop a leftover foreign inspect mount if present.
        let foreign = self.foreign_mount_point(&device.name);
        if foreign.exists() {
            let _ = self.mounter.unmount(&foreign);
            let _ = std::fs::remove_dir(&foreign);
        }
        let target = self.adopted_mount_point(id);
        if target.exists() {
            let _ = self.mounter.unmount(&target);
            let _ = std::fs::remove_dir(&target);
        }
        self.mounter
            .mount_typed(
                &device_path(&choice.name),
                &target,
                false,
                fs_opt(&choice.fs_type),
            )
            .map_err(|e| anyhow::anyhow!("Could not remount this drive. {e}"))?;
        Ok((target, true))
    }

    fn cleanup_adopt_mount(&self, mount_point: &Path, mounted_by_luna: bool) {
        crate::drives::drive_db::close_drive(mount_point);
        if mounted_by_luna {
            let _ = self.mounter.unmount(mount_point);
            let _ = std::fs::remove_dir(mount_point);
        }
    }

    fn choice_for(&self, device: &DetectedDrive) -> MountChoice {
        let parts = self.probe.probe_disk(&device.name);
        let mut choice = pick_mount_source(&device.name, &parts);
        if choice.fs_type.is_empty()
            && let Some(fs) = &device.fs_type
        {
            choice.fs_type = fs.clone();
        }
        if !is_writable_type(&choice.fs_type) && is_intrinsically_read_only(&choice.fs_type) {
            choice.needs_setup = true;
        }
        choice
    }
    /// Eject a drive that Luna knows about. Only unmounts Luna-owned mounts.
    ///
    /// A plain drive idempotently becomes `ejected` while it stays plugged in.
    /// An encrypted drive is unmounted, its container is closed, and it is
    /// marked disconnected (`missing`, no mount point): its files are
    /// unavailable until an Admin unlocks the physical drive with its password.
    pub fn eject(&self, conn: &Connection, id: &str) -> anyhow::Result<()> {
        self.forget_marker_memo();
        let Some(drive) = db::get_drive(conn, id)? else {
            anyhow::bail!("Luna doesn't know this drive.");
        };
        if drive.encrypted {
            self.eject_unmount(&drive)?;
            crate::drives::crypt::vault::mark_disconnected(conn, id)?;
            return Ok(());
        }
        if drive.state == "ejected" {
            return Ok(());
        }
        self.eject_unmount(&drive)?;
        db::set_drive_state(conn, id, "ejected")?;
        Ok(())
    }

    /// The I/O half of eject: no database access, so a slow or busy USB
    /// stick never holds the global DB lock. The caller records the new
    /// state afterwards.
    pub fn eject_unmount(&self, drive: &db::DriveRow) -> anyhow::Result<()> {
        self.forget_marker_memo();
        if !drive.mount_point.is_empty() {
            let target = Path::new(&drive.mount_point);
            crate::drives::drive_db::close_drive(target);
            if self.is_ours(target) {
                self.mounter.unmount(target).map_err(|e| {
                    if mount::is_busy(&e) {
                        anyhow::anyhow!("Close any files open from this drive, then try again.")
                    } else {
                        tracing::warn!(drive = %drive.id, error = %e, "unmount failed");
                        anyhow::anyhow!("Luna couldn't unmount this drive.")
                    }
                })?;
                let _ = std::fs::remove_dir(target);
            } else if target.is_dir() {
                // The OS mounted this drive, so Luna leaves the mount alone — but
                // "safe to unplug" must not be said while the kernel still holds
                // writes for it. (Luna OS never automounts; this is desktop hosts.)
                sync_filesystem(target)
                    .map_err(|_| anyhow::anyhow!("Luna couldn't finish writing to this drive."))?;
            }
        }
        // Ejecting an encrypted drive closes its container, whether it was
        // mounted, already closed (empty mount path), or left with a stale
        // mount path in the row: the key must never outlive the eject. A mount
        // that is still live (for example a foreign OS mount) is never closed
        // under: refuse instead.
        if drive.encrypted {
            let still_mounted = !drive.mount_point.is_empty()
                && self.mounter.is_mounted(Path::new(&drive.mount_point));
            if still_mounted {
                anyhow::bail!("Close any files open from this drive, then try again.");
            }
            self.luks.close(&drive.id)?;
        }
        Ok(())
    }

    /// Stop managing a drive: remove the `.luna` marker (when present) and
    /// forget the DB row. Files on the drive are left alone.
    ///
    /// If the drive is unplugged (`missing`) or already ejected, Luna forgets
    /// the registry row and leaves the on-disk `.luna` alone — matching the
    /// remove UI. If the stick is plugged in but not writable, Luna still
    /// unregisters when deleting `.luna` fails. Unexpected I/O on a writable,
    /// plugged-in drive remains an error.
    pub fn remove(&self, conn: &Connection, id: &str) -> anyhow::Result<()> {
        self.forget_marker_memo();
        let Some(drive) = db::get_drive(conn, id)? else {
            anyhow::bail!("Luna doesn't know this drive.");
        };
        if drive.state == "missing" || drive.state == "ejected" {
            if !drive.mount_point.is_empty() {
                crate::drives::drive_db::close_drive(Path::new(&drive.mount_point));
            }
            // A missing or ejected encrypted drive can still have a mapper left
            // open by a crash or a stale row; don't orphan the key on removal.
            if drive.encrypted {
                self.luks.close(&drive.id)?;
            }
            db::delete_drive_cascade(conn, id)?;
            return Ok(());
        }
        if drive.encrypted {
            return self.remove_encrypted(conn, &drive);
        }
        match self.clear_marker_for_remove(&drive) {
            Ok(()) => {}
            Err(_) if drive.state == "readonly" => {
                // Write-locked / RO filesystem: leave the marker, still unregister.
            }
            Err(e) => {
                let root = Path::new(&drive.mount_point);
                if !drive.mount_point.is_empty() && root.is_dir() && probe_writable(root).is_err() {
                    // Became unwritable after adopt — leave the marker.
                } else {
                    return Err(e);
                }
            }
        }
        db::delete_drive_cascade(conn, id)?;
        Ok(())
    }

    /// Remove an encrypted drive. A disconnected one (no mount point) can't be
    /// opened to delete its marker, so it is only forgotten (unlocking it again
    /// reads the marker back). A connected one loses its marker, then its
    /// container is closed.
    fn remove_encrypted(&self, conn: &Connection, drive: &db::DriveRow) -> anyhow::Result<()> {
        if !drive.mount_point.is_empty() {
            let root = Path::new(&drive.mount_point);
            crate::drives::drive_db::close_drive(root);
            if self.mounter.is_mounted(root) {
                // Kept so a failed unmount can put the marker back: without
                // it the still-registered drive could never be unlocked again.
                let ours: Vec<(String, Marker)> = luna_core::marker::read_markers(root)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|(_, m)| m.id == drive.id)
                    .collect();
                if remove_marker(root, &drive.id).is_err() {
                    anyhow::bail!(
                        "Luna couldn't remove its hidden Luna file from this drive. Try again."
                    );
                }
                if let Err(e) = self.mounter.unmount(root) {
                    for (prefix, marker) in &ours {
                        if let Err(w) = luna_core::marker::write_marker(root, marker, prefix) {
                            tracing::error!(drive = %drive.id, error = %w, "couldn't put the marker back after a failed unmount");
                        }
                    }
                    return Err(if mount::is_busy(&e) {
                        anyhow::anyhow!("Close any files open from this drive, then try again.")
                    } else {
                        anyhow::anyhow!("Luna couldn't unmount this drive.")
                    });
                }
                let _ = std::fs::remove_dir(root);
            }
        }
        self.luks.close(&drive.id)?;
        db::delete_drive_cascade(conn, &drive.id)?;
        Ok(())
    }

    /// Best-effort delete of the marker before unregistering a plugged-in drive.
    fn clear_marker_for_remove(&self, drive: &db::DriveRow) -> anyhow::Result<()> {
        let (root, remounted) = self.mount_for_remove(drive)?;
        crate::drives::drive_db::close_drive(&root);
        match remove_marker(&root, &drive.id) {
            Ok(_) => {
                if remounted || self.is_ours(&root) {
                    let _ = self.mounter.unmount(&root);
                    let _ = std::fs::remove_dir(&root);
                }
                Ok(())
            }
            Err(_e) => {
                if remounted {
                    let _ = self.mounter.unmount(&root);
                    let _ = std::fs::remove_dir(&root);
                }
                // Keep raw I/O out of the toast — users get a plain next step.
                anyhow::bail!(
                    "Luna couldn't remove its hidden Luna file from this drive. Try again."
                );
            }
        }
    }

    /// Return a live mount root for removing the marker. Remounts a
    /// Luna-owned path when eject (or a crash) left the mount point empty.
    fn mount_for_remove(&self, drive: &db::DriveRow) -> anyhow::Result<(PathBuf, bool)> {
        if !drive.mount_point.is_empty() {
            let existing = PathBuf::from(&drive.mount_point);
            if existing.is_dir() {
                // Confirm we can see the drive root (not just an empty leftover dir
                // after umount). Prefer remounting Luna-owned paths that no longer
                // show a marker and have no other top-level entries.
                if !self.is_ours(&existing)
                    || luna_core::marker::read_marker(&existing)
                        .ok()
                        .flatten()
                        .is_some()
                    || std::fs::read_dir(&existing)
                        .map(|mut d| d.next().is_some())
                        .unwrap_or(false)
                {
                    return Ok((existing, false));
                }
            }
        }

        if drive.device.is_empty() {
            anyhow::bail!(
                "Plug the drive back in so Luna can remove its hidden Luna file, then try again."
            );
        }

        let device = DetectedDrive {
            name: drive.device.clone(),
            model: drive.label.clone(),
            size_bytes: 0,
            removable: true,
            usb: true,
            mount_point: None,
            fs_type: if drive.fs_type.is_empty() {
                None
            } else {
                Some(drive.fs_type.clone())
            },
            mount_readonly: false,
            diskseq: None,
        };
        let choice = self.choice_for(&device);
        if is_luks_type(&choice.fs_type) {
            // A different, encrypted drive took this kernel name: its container
            // is not this drive's filesystem.
            anyhow::bail!(
                "Plug the drive back in so Luna can remove its hidden Luna file, then try again."
            );
        }
        let target = if !drive.mount_point.is_empty() && self.is_ours(Path::new(&drive.mount_point))
        {
            PathBuf::from(&drive.mount_point)
        } else {
            self.adopted_mount_point(&drive.id)
        };
        // Clear a stale empty mount dir left behind after eject.
        if target.exists() {
            let _ = std::fs::remove_dir(&target);
        }
        self.mounter
            .mount_typed(
                &device_path(&choice.name),
                &target,
                false,
                fs_opt(if choice.fs_type.is_empty() {
                    drive.fs_type.as_str()
                } else {
                    choice.fs_type.as_str()
                }),
            )
            .map_err(|_| {
                anyhow::anyhow!(
                    "Plug the drive back in so Luna can remove its hidden Luna file, then try again."
                )
            })?;
        Ok((target, true))
    }

    /// Check every adopted drive is still writable. Drives that fail a safe
    /// create/write/sync/delete probe transition to `readonly` — never failed
    /// — because reads usually still work and the UI can explain calmly.
    ///
    /// Before marking readonly, try a remount read-write: Linux often flips a
    /// mount to `ro` after a transient filesystem error (`errors=remount-ro`),
    /// which would otherwise leave a healthy stick stuck read-only forever.
    /// Readonly drives that pass the probe again are restored to `as_is`.
    pub fn health_check(&self, conn: &Connection) -> anyhow::Result<()> {
        let rows = db::list_drives(conn)?;
        for (id, _was, state) in self.health_probe(&rows) {
            db::set_drive_state(conn, &id, state)?;
        }
        Ok(())
    }

    /// The I/O half of [`Self::health_check`]: probes each drive in the
    /// snapshot and returns `(drive id, state it had, new state)` for those
    /// that changed. Takes no connection, so the daemon's periodic check
    /// never holds the database lock while a USB disk spins up.
    pub fn health_probe(&self, rows: &[db::DriveRow]) -> Vec<(String, String, &'static str)> {
        let mut changes = Vec::new();
        for drive in self.health_targets(rows) {
            let root = std::path::Path::new(&drive.mount_point);
            let writable = if self.write_probe_due(&drive.id, &drive.state) {
                let ok = self.ensure_writable_mount(root);
                if let Ok(mut g) = self.write_probes.lock() {
                    if ok {
                        g.insert(drive.id.clone(), std::time::Instant::now());
                    } else {
                        g.remove(&drive.id);
                    }
                }
                ok
            } else if mount_is_read_only(root) {
                // The kernel flipped it read-only (errors=remount-ro).
                self.ensure_writable_mount(root)
            } else {
                true
            };
            let next = match (drive.state.as_str(), writable) {
                ("as_is", false) => "readonly",
                ("readonly", true) => "as_is",
                _ => continue,
            };
            changes.push((drive.id.clone(), drive.state.clone(), next));
        }
        changes
    }

    /// The drives [`Self::health_probe`] looks at: mounted, not closing, and
    /// either in normal use or marked read-only.
    fn health_targets<'a>(
        &'a self,
        rows: &'a [db::DriveRow],
    ) -> impl Iterator<Item = &'a db::DriveRow> + 'a {
        rows.iter().filter(|d| {
            !d.mount_point.is_empty()
                && (d.state == "as_is" || d.state == "readonly")
                && !self.is_closing(&d.id)
                && self
                    .mounter
                    .is_mounted(std::path::Path::new(&d.mount_point))
        })
    }

    /// Whether [`Self::health_probe`] would touch any drive's disk now (a
    /// write probe, or a remount of one the kernel made read-only). False
    /// means it would change nothing; telling costs no disk I/O, so a caller
    /// can skip starting a thread for the probe.
    pub fn health_probe_due(&self, rows: &[db::DriveRow]) -> bool {
        self.health_targets(rows).any(|d| {
            self.write_probe_due(&d.id, &d.state)
                || mount_is_read_only(std::path::Path::new(&d.mount_point))
        })
    }

    /// Whether [`Self::health_probe`] writes a probe file to this drive now:
    /// it is marked read-only (to see it recover), was never probed, or its
    /// last probe is [`WRITE_PROBE_EVERY`] old. Real writes prove writability
    /// on their own, so writes since the last probe do not force another.
    fn write_probe_due(&self, id: &str, state: &str) -> bool {
        if state == "readonly" {
            return true;
        }
        let Ok(g) = self.write_probes.lock() else {
            return true;
        };
        g.get(id)
            .is_none_or(|&at| at.elapsed() >= WRITE_PROBE_EVERY)
    }

    /// Probe writes; if that fails, remount RW once and probe again.
    fn ensure_writable_mount(&self, root: &Path) -> bool {
        if probe_writable(root).is_ok() {
            return true;
        }
        if self.mounter.remount(root, false).is_err() {
            return false;
        }
        probe_writable(root).is_ok()
    }

    /// Reconcile the registry with reality: `reconcile_scan` on a snapshot,
    /// then `reconcile_apply` for the row writes. The two-phase split lets
    /// the `/drives/detected` handler run marker probes and mounts without
    /// holding the global DB lock; this wrapper keeps the simple
    /// one-connection form for boot and tests.
    pub fn reconcile(
        &self,
        conn: &Connection,
        detected: &[DetectedDrive],
    ) -> anyhow::Result<Vec<(String, PathBuf)>> {
        let rows = db::list_drives(conn)?;
        let plan = self.reconcile_scan(&rows, detected);
        self.reconcile_apply(conn, plan)
    }

    /// The I/O half of reconcile. Walks the snapshot rows against `detected`,
    /// probes markers and remounts what came back, and records the DB
    /// changes to make afterwards. Takes no connection — a slow USB stick
    /// must never stall unrelated queries.
    pub fn reconcile_scan(
        &self,
        rows: &[db::DriveRow],
        detected: &[DetectedDrive],
    ) -> ReconcilePlan {
        // Forget remembered marker ids for sticks that are no longer plugged in.
        self.marker_memo
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(name, seq), _| {
                detected
                    .iter()
                    .any(|d| &d.name == name && d.diskseq == Some(*seq))
            });
        // Cache marker ids per detected device for this pass so a missing-row
        // loop does not RO-mount the same stick once per registry entry.
        let mut marker_cache: HashMap<String, Vec<String>> = HashMap::new();
        let mut plan = ReconcilePlan::default();
        for row in rows {
            if self.is_closing(&row.id) {
                continue;
            }
            // Its marker is inside the container, so there is nothing to probe.
            if row.encrypted {
                self.reconcile_encrypted(row, &mut plan);
                continue;
            }
            let mut present_by_name = detected.iter().any(|d| d.name == row.device);
            // Kernel names are reused: after a stick is pulled, the next stick
            // plugged in is `sdb` again. A missing drive only counts as back
            // when what carries its name really has its sticker file.
            if present_by_name
                && row.state == "missing"
                && let Some(d) = detected.iter().find(|d| d.name == row.device)
            {
                let ids = marker_cache
                    .entry(d.name.clone())
                    .or_insert_with(|| self.marker_ids_on_detected(d));
                present_by_name = ids.iter().any(|id| id == &row.id);
            }
            let marker_match = if present_by_name {
                None
            } else {
                self.find_detected_by_marker(&row.id, detected, &mut marker_cache)
            };
            let present = present_by_name || marker_match.is_some();
            let rematch_name = marker_match.map(|d| d.name.as_str());
            match row.state.as_str() {
                "as_is" | "readonly" if !present => {
                    plan.set_state(&row.id, "missing");
                    // Pulled without ejecting: the mount outlives the drive and
                    // would shadow the fresh mount when it comes back.
                    self.detach_stale_mount(row);
                }
                "as_is" | "readonly" if rematch_name.is_some() => {
                    // Kernel rename while still Ready — retarget device, keep state.
                    let new_name = rematch_name.unwrap();
                    plan.set_placement(&row.id, new_name, &row.state);
                    let mut updated = row.clone();
                    updated.device = new_name.to_string();
                    let _ = self.release_foreign(new_name);
                    if self.ensure_mounted(&updated).unwrap_or(false) {
                        plan.remount_ids.push(updated.id.clone());
                    }
                }
                "as_is" | "readonly" if present && self.luna_mount_missing(row) => {
                    // Ready in the registry but nothing is mounted: a fresh boot
                    // (the stick was plugged in before power-on), a crash, or a
                    // forced unmount. A person who ejected it would have left it
                    // "ejected", so bring it back; only a drive that cannot be
                    // mounted is shown as ejected.
                    match self.remount_verified(row, detected, &mut marker_cache) {
                        Some(device) => {
                            if device != row.device {
                                plan.set_placement(&row.id, &device, &row.state);
                            }
                            plan.remount_ids.push(row.id.clone());
                        }
                        None => plan.set_state(&row.id, "ejected"),
                    }
                }
                "ejected" if !present => {
                    plan.set_state(&row.id, "missing");
                    self.detach_stale_mount(row);
                }
                "ejected" if rematch_name.is_some() => {
                    // Still plugged under a new kernel name — stay ejected, track name.
                    plan.set_placement(&row.id, rematch_name.unwrap(), "ejected");
                    let _ = self.release_foreign(rematch_name.unwrap());
                }
                "missing" if present => {
                    let new_name = rematch_name.unwrap_or(row.device.as_str());
                    let mut updated = row.clone();
                    if new_name != row.device {
                        plan.set_placement(&row.id, new_name, "as_is");
                        updated.device = new_name.to_string();
                    } else {
                        plan.set_state(&row.id, "as_is");
                    }
                    let _ = self.release_foreign(new_name);
                    // A mount left over from before the drive was pulled points
                    // at a device that no longer exists.
                    self.detach_stale_mount(row);
                    let _ = self.ensure_mounted(&updated);
                    // Always re-arm photos on Ready restore (eject->replug /
                    // missing->as_is). Prior unwatch left the indexer cold.
                    plan.remount_ids.push(updated.id.clone());
                }
                // ejected + still plugged in (same name) -> stay ejected
                _ => {}
            }
        }
        plan
    }

    /// What a mount check found for `mount_point`. Paths outside Luna's mount
    /// folders (test fixtures) are trusted, matching [`Self::mount_is_live`].
    fn mount_look_for(&self, mount_point: &str) -> crate::drives::mount::MountLook {
        use crate::drives::mount::MountLook;
        if mount_point.is_empty() {
            return MountLook::NotMounted;
        }
        let path = Path::new(mount_point);
        if !self.is_ours(path) {
            return MountLook::Mounted;
        }
        self.mounter.mount_look(path)
    }

    /// Remember an unclear mount check; returns true once the limit is reached.
    fn note_unclear_encrypted(&self, id: &str) -> bool {
        let Ok(mut map) = self.unclear_encrypted.lock() else {
            return false;
        };
        let count = map.entry(id.to_string()).or_insert(0);
        *count += 1;
        *count >= ENCRYPTED_UNCLEAR_LIMIT
    }

    fn clear_unclear_encrypted(&self, id: &str) {
        if let Ok(mut map) = self.unclear_encrypted.lock() {
            map.remove(id);
        }
    }

    /// Reconcile one encrypted drive. Reconcile never opens a container and
    /// never unmounts or closes a live open encrypted drive: a failed `/sys`
    /// or mount check on a busy drive must not pull the drive out from under
    /// its users. A remembered encrypted row is connected only when its mapper
    /// is open and its mount is live; otherwise it is recorded disconnected
    /// (the same state as an unplugged drive). An unreadable mount check on an
    /// open mapper is inconclusive, so it takes several consecutive unclear
    /// polls before disconnecting. Never binds a closed LUKS container to a row
    /// by kernel name: identity is proved only by unlocking a physical drive
    /// and reading the marker inside.
    fn reconcile_encrypted(&self, row: &db::DriveRow, plan: &mut ReconcilePlan) {
        use crate::drives::mount::MountLook;
        let mapper_open = self.luks.is_open(&row.id);
        let mount = self.mount_look_for(&row.mount_point);
        if mapper_open && mount == MountLook::Mounted {
            self.clear_unclear_encrypted(&row.id);
            // Open and mounted: leave the container and mount exactly as they
            // are. Repair only a row whose state disagrees with the live mount.
            if row.state == "missing" || row.state == "ejected" {
                plan.set_state(&row.id, "as_is");
            }
            return;
        }
        if mapper_open && mount == MountLook::Unclear {
            if !self.note_unclear_encrypted(&row.id) {
                return;
            }
            self.clear_unclear_encrypted(&row.id);
        } else {
            self.clear_unclear_encrypted(&row.id);
        }
        // Not open and mounted: record it disconnected (state missing, mount
        // point cleared). Never close the mapper here: a transient mount or
        // sysfs read must not pull the key out from under a live drive.
        if row.state != "missing" || !row.mount_point.is_empty() {
            plan.disconnect_ids.push(row.id.clone());
        }
    }

    /// The DB half of reconcile: apply the writes the scan collected, then
    /// resolve each re-mounted drive's fresh mount path for photos re-arm.
    pub fn reconcile_apply(
        &self,
        conn: &Connection,
        plan: ReconcilePlan,
    ) -> anyhow::Result<Vec<(String, PathBuf)>> {
        for write in plan.writes {
            match write {
                ReconcileWrite::State { id, state } => {
                    tracing::info!(drive = %id, state = %state, "drive state changed");
                    db::set_drive_state(conn, &id, &state)?;
                }
                ReconcileWrite::Placement { id, device, state } => {
                    tracing::info!(drive = %id, device = %device, state = %state, "drive moved to another device name");
                    db::update_drive_placement(conn, &id, &device, None, &state)?;
                }
            }
        }
        let mut remounted = Vec::new();
        for id in plan.disconnect_ids {
            // An encrypted drive whose container is not open and mounted is
            // recorded disconnected: no mount point, same as an unplugged drive.
            crate::drives::crypt::vault::mark_disconnected(conn, &id)?;
        }
        for id in plan.remount_ids {
            push_remount(&mut remounted, conn, &id);
        }
        // A drive that just came back may hold backups Luna has no record of.
        for (id, path) in &remounted {
            if let Ok(Some(drive)) = db::get_drive(conn, id) {
                if let Err(e) =
                    crate::notices::publish_drive_repair(conn, id, path.to_str().unwrap_or(""))
                {
                    tracing::warn!(
                        drive = %id,
                        error = %e,
                        "could not record the drive repair notice"
                    );
                }
                crate::backup::drive_backup::rebuild_for_drive(conn, &drive);
            }
        }
        Ok(remounted)
    }

    /// Find a detected device carrying a `.luna-*` marker id that matches
    /// `row_id`. Uses an existing mount when available; otherwise briefly
    /// mounts RO at a foreign path (read-only — never writes), then unmounts.
    /// `marker_cache` is keyed by detected device name for one reconcile pass.
    fn find_detected_by_marker<'a>(
        &self,
        row_id: &str,
        detected: &'a [DetectedDrive],
        marker_cache: &mut HashMap<String, Vec<String>>,
    ) -> Option<&'a DetectedDrive> {
        for d in detected {
            let ids = marker_cache
                .entry(d.name.clone())
                .or_insert_with(|| self.marker_ids_on_detected(d));
            if ids.iter().any(|id| id == row_id) {
                return Some(d);
            }
        }
        None
    }

    /// Read every `.luna-*` marker id on a detected device (a drive shared by
    /// two Lunas can carry more than one). Mounts RO briefly when unmounted.
    fn marker_ids_on_detected(&self, device: &DetectedDrive) -> Vec<String> {
        let ids_at = |mp: &Path| -> Vec<String> {
            luna_core::marker::read_markers(mp)
                .unwrap_or_default()
                .into_iter()
                .map(|(_, m)| m.id)
                .collect()
        };
        if let Some(mp) = device.mount_point.as_deref() {
            return ids_at(Path::new(mp));
        }
        // A disk being erased has no markers worth reading, and mounting it
        // would get in the way.
        if self.is_formatting_device(&device.name) {
            return Vec::new();
        }
        // A stick we already read under this plug-in gets no second mount.
        let memo_key = device.diskseq.map(|seq| (device.name.clone(), seq));
        if let Some(key) = &memo_key
            && let Some(ids) = self
                .marker_memo
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(key)
                .cloned()
        {
            return ids;
        }
        // Unmounted stick: brief RO foreign mount, read marker, tear down. Peek and
        // inspect use the same mount point, so take turns with them.
        let _look = self.look_lock.lock().unwrap_or_else(|e| e.into_inner());
        let choice = self.choice_for(device);
        if is_luks_type(&choice.fs_type) {
            // The marker is inside the container; a raw LUKS partition has
            // nothing to mount read-only.
            return Vec::new();
        }
        let target = self.foreign_mount_point(&device.name);
        if self
            .mounter
            .mount_typed(
                &device_path(&choice.name),
                &target,
                true,
                fs_opt(&choice.fs_type),
            )
            .is_err()
        {
            return Vec::new();
        }
        let ids = ids_at(&target);
        let _ = self.mounter.unmount(&target);
        let _ = std::fs::remove_dir(&target);
        if let Some(key) = memo_key {
            self.marker_memo
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(key, ids.clone());
        }
        ids
    }

    /// Mount a registered drive again where it was, and make sure the stick
    /// that answered to its kernel name really is this drive (names are handed
    /// out in plug-in order, so after a reboot two sticks can swap them). Returns
    /// the kernel name it was found under, or `None` when it cannot be mounted.
    fn remount_verified(
        &self,
        row: &db::DriveRow,
        detected: &[DetectedDrive],
        marker_cache: &mut HashMap<String, Vec<String>>,
    ) -> Option<String> {
        let path = Path::new(&row.mount_point);
        let is_this_drive = |p: &Path| {
            luna_core::marker::read_marker(p)
                .ok()
                .flatten()
                .is_some_and(|m| m.id == row.id)
        };
        if self.ensure_mounted(row).unwrap_or(false) {
            if is_this_drive(path) {
                return Some(row.device.clone());
            }
            // Someone else's stick under the old name.
            let _ = self.mounter.unmount(path);
        }
        let found = self.find_detected_by_marker(&row.id, detected, marker_cache)?;
        if found.name == row.device {
            return None;
        }
        let mut moved = row.clone();
        moved.device = found.name.clone();
        let _ = self.release_foreign(&found.name);
        if self.ensure_mounted(&moved).unwrap_or(false) && is_this_drive(path) {
            return Some(found.name.clone());
        }
        None
    }

    /// Let go of the mount a pulled drive left behind (see `Mounter::detach_stale`).
    fn detach_stale_mount(&self, row: &db::DriveRow) {
        if row.mount_point.is_empty() {
            return;
        }
        let path = Path::new(&row.mount_point);
        if self.is_ours(path)
            && let Err(e) = self.mounter.detach_stale(path)
        {
            tracing::warn!(drive = %row.id, error = %e, "could not let go of the mount of a drive that was pulled out");
        }
    }

    /// True when this row claims a Luna-owned mount that is not live.
    fn luna_mount_missing(&self, row: &db::DriveRow) -> bool {
        if row.mount_point.is_empty() {
            return false;
        }
        let path = Path::new(&row.mount_point);
        self.is_ours(path) && !self.mounter.is_mounted(path)
    }

    /// True when a drive's mount point can be used: it is set, and if it is
    /// a Luna-owned path it is really mounted. Paths outside Luna's `mounts/`
    /// folders (test fixtures) are trusted.
    pub fn mount_is_live(&self, mount_point: &str) -> bool {
        let path = Path::new(mount_point);
        !mount_point.is_empty() && !(self.is_ours(path) && !self.mounter.is_mounted(path))
    }

    /// Best-effort remount after a drive returns from `missing`.
    /// Returns `true` when a mount was (re)created.
    fn ensure_mounted(&self, drive: &db::DriveRow) -> anyhow::Result<bool> {
        if drive.mount_point.is_empty() || drive.device.is_empty() {
            return Ok(false);
        }
        let target = Path::new(&drive.mount_point);
        if !self.is_ours(target) {
            return Ok(false);
        }
        if self.mounter.is_mounted(target) {
            return Ok(false);
        }
        let (_, _) = self.mount_for_remove(drive)?;
        Ok(true)
    }

    /// Release the read-only mount Luna opened to inspect a foreign drive.
    /// Idempotent: a drive that was never inspected, was already released, or
    /// has been unplugged is success. If a normal unmount fails (for example
    /// the drive was pulled out), the mount point is detached instead.
    pub fn release_foreign(&self, device_name: &str) -> anyhow::Result<()> {
        let target = self.foreign_mount_point(device_name);
        if target.exists() {
            // Only a real release clears the memo: reconcile calls this on every pass.
            self.forget_marker_memo();
            if let Err(err) = self.mounter.unmount(&target) {
                tracing::debug!(error = %err, "normal unmount failed; detaching instead");
                self.mounter.detach_stale(&target)?;
            }
            let _ = std::fs::remove_dir(&target);
        }
        Ok(())
    }

    /// Briefly mount a detected but unmounted device read-only at a foreign
    /// path, run `f` on its root, then unmount. Used by the boot-time
    /// recovery scan for sticks that were plugged in before power-on.
    /// Returns `None` when the device is already mounted or the mount fails.
    pub fn with_temp_ro_mount<R>(
        &self,
        device: &DetectedDrive,
        f: impl FnOnce(&Path) -> R,
    ) -> Option<R> {
        if device.mount_point.is_some() || self.is_formatting_device(&device.name) {
            return None;
        }
        let choice = self.choice_for(device);
        if is_luks_type(&choice.fs_type) {
            // Never probe a locked LUKS partition with a read-only mount:
            // the filesystem is inside the container, behind its password.
            return None;
        }
        let target = self.foreign_mount_point(&device.name);
        if self
            .mounter
            .mount_typed(
                &device_path(&choice.name),
                &target,
                true,
                fs_opt(&choice.fs_type),
            )
            .is_err()
        {
            return None;
        }
        let out = f(&target);
        let _ = self.mounter.unmount(&target);
        let _ = std::fs::remove_dir(&target);
        Some(out)
    }

    pub(crate) fn foreign_mount_point(&self, device_name: &str) -> PathBuf {
        self.foreign_base.join(sanitize(device_name))
    }

    pub(crate) fn adopted_mount_point(&self, id: &str) -> PathBuf {
        self.adopted_base.join(id)
    }

    /// A system path, excluding Luna's own mounts: they live under the data
    /// directory (`/var/lib/luna/...` on a real Luna), which would otherwise
    /// look like part of the OS.
    pub(crate) fn is_system_mount(&self, path: &Path) -> bool {
        !self.is_ours(path) && !is_mock_drive(path) && is_system_mountpoint(path)
    }

    fn is_ours(&self, path: &Path) -> bool {
        path.starts_with(&self.foreign_base) || path.starts_with(&self.adopted_base)
    }
}

/// Write out everything the kernel still holds for the filesystem at `path`.
pub fn sync_filesystem(path: &Path) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;
    let dir = std::fs::File::open(path)?;
    #[cfg(target_os = "linux")]
    {
        // SAFETY: syncfs only reads the descriptor, which `dir` keeps open.
        if unsafe { libc::syncfs(dir.as_raw_fd()) } == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        // macOS has no syncfs; F_FULLFSYNC also flushes the drive's hardware
        // cache, but not every fd accepts it, so fall back to global sync().
        if unsafe { libc::fcntl(dir.as_raw_fd(), libc::F_FULLFSYNC) } != 0 {
            unsafe { libc::sync() };
        }
        Ok(())
    }
}

fn fs_opt(fs_type: &str) -> Option<&str> {
    if fs_type.is_empty() {
        None
    } else {
        Some(fs_type)
    }
}

/// Every mount point any partition of `disk` currently has (from
/// `/proc/mounts`) — not just the one detection happened to report.
pub(crate) fn mounted_points_for_disk(disk: &str) -> Vec<PathBuf> {
    let mounts = std::fs::read_to_string("/proc/mounts").unwrap_or_default();
    mounted_points_for_disk_in(&mounts, disk)
}

fn mounted_points_for_disk_in(mounts: &str, disk: &str) -> Vec<PathBuf> {
    let mut points = Vec::new();
    for line in mounts.lines() {
        let mut fields = line.split_whitespace();
        let Some(device) = fields.next() else {
            continue;
        };
        let Some(point) = fields.next() else { continue };
        let name = Path::new(device)
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| device.to_string());
        if detect::is_partition_of(disk, &name) {
            points.push(PathBuf::from(point.replace("\\040", " ")));
        }
    }
    points
}

/// Dev mock drives are plain folders under the data directory, which on a dev
/// machine sits under `/home`. They are not the OS disk.
fn is_mock_drive(path: &Path) -> bool {
    crate::dev_mock::enabled() && path.starts_with(crate::dev_mock::mock_drives_path())
}

fn is_system_mountpoint(path: &Path) -> bool {
    let Some(s) = path.to_str() else {
        return true;
    };
    // Desktop automounters put removable media under /run/media and /media.
    // Those are USB sticks, not the OS, even though /run is a system path.
    if s.starts_with("/run/media/") || s.starts_with("/media/") {
        return false;
    }
    matches!(
        s,
        "/" | "/boot"
            | "/boot/efi"
            | "/efi"
            | "/usr"
            | "/etc"
            | "/var"
            | "/run"
            | "/root"
            | "/sys"
            | "/proc"
            | "/dev"
            | "/home"
    ) || s.starts_with("/boot/")
        || s.starts_with("/usr/")
        || s.starts_with("/sys/")
        || s.starts_with("/proc/")
        || s.starts_with("/dev/")
        || s.starts_with("/var/")
        || s.starts_with("/run/")
        || s.starts_with("/home/")
}

fn is_erofs(err: &impl std::fmt::Display) -> bool {
    let text = err.to_string().to_ascii_lowercase();
    text.contains("read-only file system")
        || text.contains("erofs")
        || text.contains("os error 30")
        || text.contains("read-only filesystem")
}

/// True when the filesystem holding `root` is mounted read-only right now.
/// Only reads the kernel's mount flags: no disk I/O.
fn mount_is_read_only(root: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(path) = std::ffi::CString::new(root.as_os_str().as_bytes()) else {
        return false;
    };
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `path` is NUL-terminated and `st` is a valid out-pointer.
    if unsafe { libc::statvfs(path.as_ptr(), &mut st) } != 0 {
        return false;
    }
    st.f_flag & libc::ST_RDONLY != 0
}

/// Safe create/write/sync/delete probe — shared by adoption and health checks.
pub(crate) fn probe_writable(root: &Path) -> anyhow::Result<()> {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let probe = root.join(format!(".luna-write-test.{}.{nonce}", std::process::id()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)?;
    use std::io::Write;
    file.write_all(b"luna")?;
    file.sync_all()?;
    drop(file);
    std::fs::remove_file(&probe)?;
    Ok(())
}

fn sanitize(name: &str) -> String {
    name.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect()
}

fn push_remount(out: &mut Vec<(String, PathBuf)>, conn: &Connection, drive_id: &str) {
    if let Ok(Some(fresh)) = db::get_drive(conn, drive_id)
        && !fresh.mount_point.is_empty()
    {
        out.push((fresh.id, PathBuf::from(fresh.mount_point)));
    }
}

fn device_path(name: &str) -> String {
    format!("/dev/{name}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drives::crypt::luks::Luks;
    use crate::drives::fsprobe::MockFsProbe;
    use crate::drives::mount::shared_mock;

    #[test]
    fn desktop_automount_paths_are_not_system_mountpoints() {
        assert!(!is_system_mountpoint(Path::new(
            "/run/media/max/GENERAL UDISK"
        )));
        assert!(!is_system_mountpoint(Path::new("/media/max/stick")));
        assert!(is_system_mountpoint(Path::new("/run")));
        assert!(is_system_mountpoint(Path::new("/run/user/1000")));
        assert!(is_system_mountpoint(Path::new("/")));
    }

    #[test]
    fn lunas_own_mounts_under_the_data_dir_are_not_system_mounts() {
        // On a real Luna the data dir is /var/lib/luna, which is a system path.
        let mgr = DriveManager::new(shared_mock(), Path::new("/var/lib/luna"));
        assert!(!mgr.is_system_mount(Path::new("/var/lib/luna/mounts/foreign/sda")));
        assert!(!mgr.is_system_mount(Path::new("/var/lib/luna/mounts/drives/abc")));
        assert!(mgr.is_system_mount(Path::new("/var/lib/other")));
        assert!(mgr.is_system_mount(Path::new("/")));
    }

    fn detected(name: &str, mount: Option<&str>) -> DetectedDrive {
        DetectedDrive {
            name: name.into(),
            model: "Test Drive".into(),
            size_bytes: 1000,
            removable: true,
            usb: true,
            mount_point: mount.map(String::from),
            fs_type: Some("ext4".into()),
            mount_readonly: false,
            diskseq: None,
        }
    }

    /// A stick coming back: the OS mounts it where it was before, so Luna can
    /// read its sticker file and tell it from a different stick with the same
    /// kernel name.
    fn replugged(
        mounter: &crate::drives::mount::MockMounter,
        row: &db::DriveRow,
        name: &str,
    ) -> DetectedDrive {
        mounter
            .mount(&format!("/dev/{name}"), Path::new(&row.mount_point), false)
            .unwrap();
        detected(name, Some(&row.mount_point))
    }

    #[test]
    fn inspect_mounts_read_only_and_probes_write() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let mgr = DriveManager::new(mounter.clone(), root.path());
        let dev = detected("sdz", None);

        let inspection = mgr.inspect(&dev).unwrap();
        assert!(inspection.mounted_by_luna);
        assert!(!inspection.has_marker);
        assert!(inspection.readable);
        assert!(inspection.writable);
        assert_eq!(
            inspection.summary,
            luna_core::scan::TopLevelSummary::default()
        );
        let calls = mounter.mounts.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert!(calls[0].2, "foreign inspection must start read-only");
        let remounts = mounter.remounts.lock().unwrap();
        assert!(
            remounts.iter().any(|r| !r.1) && remounts.iter().any(|r| r.1),
            "inspect briefly remounts RW to probe, then back to RO: {remounts:?}"
        );
    }

    #[test]
    fn peek_lists_what_is_on_a_mounted_drive_and_writes_nothing() {
        let root = tempfile::tempdir().unwrap();
        let mgr = DriveManager::new(shared_mock(), root.path());
        let stick = root.path().join("stick");
        std::fs::create_dir_all(stick.join("Holiday")).unwrap();
        std::fs::write(stick.join("notes.txt"), b"hi").unwrap();
        std::fs::write(stick.join(".secret"), b"x").unwrap();
        let before: Vec<_> = std::fs::read_dir(&stick)
            .unwrap()
            .flatten()
            .map(|e| e.file_name())
            .collect();

        let peek = mgr.peek(&detected("sdz", stick.to_str()));
        assert!(peek.readable);
        assert!(!peek.has_marker);
        assert_eq!((peek.summary.folders, peek.summary.files), (1, 2));
        assert!(
            peek.summary
                .entries
                .iter()
                .all(|e| !e.name.starts_with('.'))
        );

        let after: Vec<_> = std::fs::read_dir(&stick)
            .unwrap()
            .flatten()
            .map(|e| e.file_name())
            .collect();
        assert_eq!(before.len(), after.len(), "peek must not add a probe file");
    }

    #[test]
    fn inspect_reports_not_writable_when_probe_fails() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let mgr = DriveManager::new(mounter, root.path());
        let existing = root.path().join("ro-usb");
        std::fs::create_dir_all(&existing).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&existing).unwrap().permissions();
            perms.set_mode(0o555);
            std::fs::set_permissions(&existing, perms).unwrap();
        }
        let mut dev = detected("sdz", existing.to_str());
        dev.mount_readonly = false;
        let inspection = mgr.inspect(&dev).unwrap();
        assert!(inspection.readable);
        assert!(!inspection.writable);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&existing).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&existing, perms).unwrap();
        }
    }

    #[test]
    fn adopt_writes_marker_and_db_row() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let dev = detected("sdz", None);

        // Inspection first, like the real flow.
        let inspection = mgr.inspect(&dev).unwrap();
        assert!(inspection.mounted_by_luna);

        let row = mgr.adopt(&conn, &dev, "Photos Drive").unwrap();
        assert_eq!(row.label, "Photos Drive");
        assert_eq!(row.state, "as_is");
        assert_eq!(row.device, "sdz");

        let marker = luna_core::marker::read_marker(Path::new(&row.mount_point))
            .unwrap()
            .unwrap();
        assert_eq!(marker.id, row.id);

        let calls = mounter.mounts.lock().unwrap();
        assert_eq!(calls.len(), 2, "read-only inspect, then read-write adopt");
        assert!(!calls[1].2);
        assert!(
            !mounter.unmounts.lock().unwrap().is_empty(),
            "foreign mount released"
        );
    }

    #[test]
    fn adopt_does_not_copy_the_offsite_signing_key() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        crate::backup::offsite::identity::load_or_create(&conn, 1).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let dev = detected("sdz", None);

        let row = mgr.adopt(&conn, &dev, "Photos Drive").unwrap();

        let drive = drive_db::open(Path::new(&row.mount_point)).unwrap();
        let has_signing_keys: bool = drive
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'offsite_signing_keys')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!has_signing_keys);
    }

    #[test]
    fn a_drive_added_again_after_a_reset_keeps_its_backup_copies_and_they_come_back_paused() {
        use crate::backup::drive_store::{MANIFEST_FORMAT, Manifest, Store};
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        // A backup drive after a factory reset: the marker is gone, the backups
        // folder (named after the old prefix) is still there.
        let drive = dir.join("backup-usb");
        std::fs::create_dir_all(&drive).unwrap();
        let old_prefix = format!("{}{}", luna_core::marker::MARKER_PREFIX, Uuid::new_v4());
        let layout = crate::drives::layout::Layout::from_prefix(old_prefix.clone());
        let store = Store::open(&drive, &layout, "b1").unwrap();
        store
            .write_manifest(&Manifest {
                format: MANIFEST_FORMAT,
                protection_id: "b1".into(),
                luna_id: None,
                source_drive_id: "gone-drive".into(),
                source_drive_label: "Photos".into(),
                source_path: "Docs".into(),
                private_owner: None,
                created_by: "someone-from-before".into(),
                created_at: 1,
                access: Default::default(),
                last_ok_at: 0,
                deleted: Default::default(),
                paused_secs: 0,
                paused_since: 0,
            })
            .unwrap();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", drive.to_str()), "Backup")
            .unwrap();

        // The drive took its old prefix back, so the backups folder is still its own.
        assert!(
            luna_core::marker::find_markers(Path::new(&row.mount_point))
                .iter()
                .any(|(prefix, _)| *prefix == old_prefix)
        );
        // And adding it brought the backup back at once, waiting to be resumed.
        let back = db::get_protection(&conn, "b1").unwrap().unwrap();
        assert_eq!(back.state, db::PROTECTION_PAUSED);
        assert_eq!(back.target_drive, row.id);
    }

    #[test]
    fn adopt_recovers_from_os_readonly_by_remounting() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let existing = dir.join("locked-usb");
        std::fs::create_dir_all(&existing).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&existing).unwrap().permissions();
            perms.set_mode(0o555);
            std::fs::set_permissions(&existing, perms).unwrap();
        }
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let mut dev = detected("sdz", existing.to_str());
        dev.mount_readonly = false;
        let row = mgr.adopt(&conn, &dev, "Photos Drive").unwrap();
        // Recovery remounts at a Luna-owned path where the marker can be written.
        assert!(row.mount_point.contains("mounts/drives"));
        assert!(
            luna_core::marker::read_marker(Path::new(&row.mount_point))
                .unwrap()
                .is_some()
        );
        assert_eq!(db::list_drives(&conn).unwrap().len(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&existing).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&existing, perms).unwrap();
        }
    }

    #[test]
    fn adopt_refuses_when_remount_stays_readonly_and_leaves_no_db_row() {
        let mounter = shared_mock();
        *mounter.fail_mount.lock().unwrap() = true;
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let existing = dir.join("locked-usb");
        std::fs::create_dir_all(&existing).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&existing).unwrap().permissions();
            perms.set_mode(0o555);
            std::fs::set_permissions(&existing, perms).unwrap();
        }
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter, dir);
        let dev = detected("sdz", existing.to_str());
        // Pretend OS already mounted it (no new mount until recovery).
        let err = mgr
            .adopt(&conn, &dev, "Photos Drive")
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("lock switch") || err.contains("read-only"),
            "unexpected error: {err}"
        );
        assert!(db::list_drives(&conn).unwrap().is_empty());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&existing).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&existing, perms).unwrap();
        }
    }

    #[test]
    fn remove_deletes_marker_and_db_row() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter, dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", None), "Photos Drive")
            .unwrap();
        let mount = PathBuf::from(&row.mount_point);
        assert!(luna_core::marker::read_marker(&mount).unwrap().is_some());

        mgr.remove(&conn, &row.id).unwrap();
        assert!(db::get_drive(&conn, &row.id).unwrap().is_none());
        // Luna-owned mounts are unmounted and the empty mount dir is removed.
        assert!(
            !mount.exists()
                || luna_core::marker::read_marker(&mount)
                    .ok()
                    .flatten()
                    .is_none()
        );
    }

    #[test]
    fn remove_on_os_mount_only_deletes_marker() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let existing = dir.join("os-usb");
        std::fs::create_dir_all(&existing).unwrap();
        std::fs::write(existing.join("keep-me.txt"), b"hello").unwrap();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter, dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", existing.to_str()), "Photos Drive")
            .unwrap();
        assert!(crate::drives::drive_db::find_db_file(&existing).is_some());

        mgr.remove(&conn, &row.id).unwrap();
        assert!(db::get_drive(&conn, &row.id).unwrap().is_none());
        assert!(crate::drives::drive_db::find_db_file(&existing).is_none());
        assert_eq!(
            std::fs::read(existing.join("keep-me.txt")).unwrap(),
            b"hello"
        );
    }

    #[test]
    fn remove_after_eject_forgets_db_without_remount() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", None), "Photos Drive")
            .unwrap();
        let mount = PathBuf::from(&row.mount_point);
        assert!(luna_core::marker::read_marker(&mount).unwrap().is_some());

        mgr.eject(&conn, &row.id).unwrap();
        assert!(
            !mount.exists(),
            "eject must clear the Luna mount point like a real umount"
        );
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "ejected"
        );

        let mounts_before = mounter.mount_count();
        mgr.remove(&conn, &row.id).unwrap();
        assert_eq!(
            mounter.mount_count(),
            mounts_before,
            "ejected remove must not remount — leaving the marker is fine"
        );
        assert!(db::get_drive(&conn, &row.id).unwrap().is_none());
    }

    #[test]
    fn remove_after_eject_forgets_db_even_when_remount_would_fail() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", None), "Photos Drive")
            .unwrap();
        mgr.eject(&conn, &row.id).unwrap();
        *mounter.fail_mount.lock().unwrap() = true;

        mgr.remove(&conn, &row.id).unwrap();
        assert!(
            db::get_drive(&conn, &row.id).unwrap().is_none(),
            "ejected remove must unregister even if remounting the marker would fail"
        );
    }

    #[test]
    fn remove_readonly_unregisters_when_marker_undeletable() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let existing = dir.join("ro-usb");
        std::fs::create_dir_all(&existing).unwrap();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter, dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", existing.to_str()), "Locked Stick")
            .unwrap();
        db::set_drive_state(&conn, &row.id, "readonly").unwrap();
        let marker = crate::drives::drive_db::find_db_file(&existing).unwrap();
        assert!(marker.is_file());
        // Directory not writable -> deleting the marker fails.
        let mut perms = std::fs::metadata(&existing).unwrap().permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(&existing, perms).unwrap();

        mgr.remove(&conn, &row.id).unwrap();
        assert!(db::get_drive(&conn, &row.id).unwrap().is_none());
        assert!(
            marker.is_file(),
            "the marker stays when the stick cannot be written"
        );

        let mut perms = std::fs::metadata(&existing).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        {
            perms.set_readonly(false);
        }
        std::fs::set_permissions(&existing, perms).unwrap();
    }

    #[test]
    fn eject_only_touches_luna_owned_mounts() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let dev = detected("sdz", None);
        let row = mgr.adopt(&conn, &dev, "Backup Drive").unwrap();

        mgr.eject(&conn, &row.id).unwrap();
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "ejected"
        );
        assert_eq!(mounter.unmounts.lock().unwrap().len(), 1);
    }

    #[test]
    fn eject_is_idempotent_when_already_unmounted() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", None), "Backup Drive")
            .unwrap();

        mgr.eject(&conn, &row.id).unwrap();
        let unmounts_after_first = mounter.unmounts.lock().unwrap().len();
        // Second eject must succeed and keep ejected — no raw umount failure.
        mgr.eject(&conn, &row.id).unwrap();
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "ejected"
        );
        assert_eq!(
            mounter.unmounts.lock().unwrap().len(),
            unmounts_after_first,
            "already-ejected must not unmount again"
        );
    }

    #[test]
    fn reconcile_keeps_ejected_while_still_plugged_in() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter, dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", None), "Backup Drive")
            .unwrap();
        mgr.eject(&conn, &row.id).unwrap();

        // Still plugged in — must stay ejected (the bug was flipping to Ready).
        mgr.reconcile(&conn, &[detected("sdz", None)]).unwrap();
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "ejected"
        );
    }

    #[test]
    fn a_ready_drive_with_no_mount_after_a_reboot_is_mounted_again() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", None), "Backup Drive")
            .unwrap();
        // A reboot: the stick is plugged in, Luna's mount is gone, the registry still says Ready.
        mounter.unmount(Path::new(&row.mount_point)).unwrap();
        assert!(!mounter.is_mounted(Path::new(&row.mount_point)));

        let remounted = mgr.reconcile(&conn, &[detected("sdz", None)]).unwrap();
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "as_is"
        );
        assert!(mounter.is_mounted(Path::new(&row.mount_point)));
        assert!(
            remounted.iter().any(|(id, _)| id == &row.id),
            "photos must be re-armed"
        );
    }

    #[test]
    fn a_ready_drive_that_cannot_be_mounted_again_shows_as_ejected() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", None), "Backup Drive")
            .unwrap();
        mounter.unmount(Path::new(&row.mount_point)).unwrap();
        *mounter.fail_mount.lock().unwrap() = true;

        mgr.reconcile(&conn, &[detected("sdz", None)]).unwrap();
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "ejected"
        );
    }

    #[test]
    fn reconcile_marks_missing_and_restores_on_return() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", None), "Backup Drive")
            .unwrap();

        // Drive gone.
        mgr.reconcile(&conn, &[]).unwrap();
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "missing"
        );

        // Drive back — must report photos remount so callers re-arm watch_mount.
        let remounted = mgr
            .reconcile(&conn, &[replugged(&mounter, &row, "sdz")])
            .unwrap();
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "as_is"
        );
        assert!(
            remounted
                .iter()
                .any(|(id, mp)| { id == &row.id && mp == &PathBuf::from(&row.mount_point) }),
            "Ready restore must list the drive for photos re-arm, got {remounted:?}"
        );
    }

    #[test]
    fn a_drive_pulled_without_ejecting_gives_up_its_mount() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", None), "Pulled Drive")
            .unwrap();
        let mount = PathBuf::from(&row.mount_point);
        assert!(mounter.is_mounted(&mount));
        // Unplugged with no eject: the old mount must not outlive the drive,
        // or the fresh mount on replug never happens and the files look gone.
        mgr.reconcile(&conn, &[]).unwrap();
        assert!(!mounter.is_mounted(&mount), "stale mount left behind");
        mgr.reconcile(&conn, &[replugged(&mounter, &row, "sdz")])
            .unwrap();
        assert!(mounter.is_mounted(&mount), "replug did not mount again");
    }

    #[test]
    fn a_different_stick_with_a_reused_name_is_not_the_missing_drive() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter, dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", None), "First stick")
            .unwrap();
        mgr.reconcile(&conn, &[]).unwrap();
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "missing"
        );
        // Another stick takes the name `sdz`. Its own mount has no sticker file.
        let other_mount = dir.join("other-stick");
        std::fs::create_dir_all(&other_mount).unwrap();
        let other = detected("sdz", other_mount.to_str());
        mgr.reconcile(&conn, &[other]).unwrap();
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "missing",
            "a stranger on the same name must not revive the missing drive"
        );
    }

    #[test]
    fn reconcile_ready_restore_lists_photos_rearm() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let row = mgr.adopt(&conn, &detected("sdz", None), "Photos").unwrap();

        let first = mgr
            .reconcile(&conn, &[replugged(&mounter, &row, "sdz")])
            .unwrap();
        assert!(
            first.is_empty(),
            "already-Ready drive must not re-arm every poll"
        );

        mgr.reconcile(&conn, &[]).unwrap();
        let remounted = mgr
            .reconcile(&conn, &[replugged(&mounter, &row, "sdz")])
            .unwrap();
        assert_eq!(remounted.len(), 1);
        assert_eq!(remounted[0].0, row.id);
        assert_eq!(remounted[0].1, PathBuf::from(&row.mount_point));
    }

    /// USB adopted as `sdc` comes back as `sdd` with the same `.luna` marker.
    /// Reconcile rematches by marker UUID, updates `device`, and restores Ready
    /// so the stick is not listed under Unrecognized Drives.
    #[test]
    fn reconcile_rematches_by_marker_when_kernel_name_changes() {
        let mounter = shared_mock();
        let mounter_handle = mounter.clone();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter, dir);

        // Adopt under kernel name sdc; marker lands on Luna mount with row.id.
        let row = mgr
            .adopt(&conn, &detected("sdc", None), "General UDisk")
            .unwrap();
        assert_eq!(row.device, "sdc");
        assert_eq!(row.state, "as_is");
        let marker_on_adopt = luna_core::marker::read_marker(Path::new(&row.mount_point))
            .unwrap()
            .expect("adopt writes .luna-<uuid>.sqlite3");
        assert_eq!(marker_on_adopt.id, row.id);

        // Unplug -> missing.
        mgr.reconcile(&conn, &[]).unwrap();
        let after_unplug = db::get_drive(&conn, &row.id).unwrap().unwrap();
        assert_eq!(after_unplug.state, "missing");
        assert_eq!(after_unplug.device, "sdc");

        // Replug: same filesystem, new kernel name sdd, mounted again at the
        // old path (the OS or Luna mounts it; the pulled mount was released).
        mounter_handle
            .mount("/dev/sdd", Path::new(&row.mount_point), false)
            .unwrap();
        let replugged = DetectedDrive {
            name: "sdd".into(),
            model: "General UDisk".into(),
            size_bytes: 1000,
            removable: true,
            usb: true,
            mount_point: Some(row.mount_point.clone()),
            fs_type: Some("ext4".into()),
            mount_readonly: false,
            diskseq: None,
        };
        let marker_on_sdd = luna_core::marker::read_marker(Path::new(&row.mount_point))
            .unwrap()
            .expect("marker still on stick");
        assert_eq!(marker_on_sdd.id, row.id, "UUID is available for rematch");

        mgr.reconcile(&conn, &[replugged]).unwrap();
        let after = db::get_drive(&conn, &row.id).unwrap().unwrap();

        assert_eq!(after.state, "as_is");
        assert_eq!(after.device, "sdd");

        // Mirror API filter: as_is rows contribute to known_devices.
        let known_devices: std::collections::HashSet<String> = db::list_drives(&conn)
            .unwrap()
            .into_iter()
            .filter(|d| d.state == "as_is" || d.state == "readonly")
            .map(|d| d.device)
            .collect();
        assert!(
            known_devices.contains("sdd"),
            "sdd in known_devices -> UI must not list it as Unknown"
        );
        assert!(
            !known_devices.contains("sdc"),
            "old sdc name is no longer the registered device"
        );
    }

    /// Ejected stick that returns under a new kernel name stays ejected
    /// (presence via marker) and does not auto-restore to Ready.
    #[test]
    fn reconcile_keeps_ejected_when_kernel_name_changes() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter, dir);

        let row = mgr
            .adopt(&conn, &detected("sdc", None), "Backup Drive")
            .unwrap();
        let marker_id = row.id.clone();
        mgr.eject(&conn, &row.id).unwrap();
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "ejected"
        );

        // Eject cleared the Luna mount; expose the same marker under a probe path
        // as if the stick were still plugged with a new kernel name.
        let probe = dir.join("probe_sdd");
        std::fs::create_dir_all(&probe).unwrap();
        luna_core::marker::write_marker(
            &probe,
            &luna_core::marker::Marker::new(marker_id, "Backup Drive"),
            &luna_core::marker::pick_prefix(&probe).unwrap(),
        )
        .unwrap();
        let renamed = DetectedDrive {
            name: "sdd".into(),
            model: "Backup Drive".into(),
            size_bytes: 1000,
            removable: true,
            usb: true,
            mount_point: Some(probe.to_string_lossy().into_owned()),
            fs_type: Some("ext4".into()),
            mount_readonly: false,
            diskseq: None,
        };
        mgr.reconcile(&conn, &[renamed]).unwrap();
        let after = db::get_drive(&conn, &row.id).unwrap().unwrap();
        assert_eq!(
            after.state, "ejected",
            "must not auto-restore while still plugged"
        );
        assert_eq!(
            after.device, "sdd",
            "track the new kernel name while ejected"
        );
    }

    /// Unmounted stick (no mount_point) is rematched by briefly mounting RO
    /// to read `.luna`, then restored RW via ensure_mounted.
    #[test]
    fn reconcile_rematches_unmounted_stick_via_ro_marker_probe() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);

        let row = mgr
            .adopt(&conn, &detected("sdc", None), "Travel Stick")
            .unwrap();
        let marker = luna_core::marker::read_marker(Path::new(&row.mount_point))
            .unwrap()
            .expect("adopt writes .luna-<uuid>.sqlite3");

        mgr.reconcile(&conn, &[]).unwrap();
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "missing"
        );

        // Plant marker at foreign/sdd and unmount so MockMounter shadows it;
        // the RO probe during rematch remounts and restores the marker.
        let foreign = dir.join("mounts/foreign/sdd");
        std::fs::create_dir_all(&foreign).unwrap();
        luna_core::marker::write_marker(
            &foreign,
            &luna_core::marker::Marker::new(marker.id.clone(), "Travel Stick"),
            &luna_core::marker::pick_prefix(&foreign).unwrap(),
        )
        .unwrap();
        mounter.mount("/dev/sdd", &foreign, true).unwrap();
        mounter.unmount(&foreign).unwrap();

        mgr.reconcile(&conn, &[detected("sdd", None)]).unwrap();
        let after = db::get_drive(&conn, &row.id).unwrap().unwrap();
        assert_eq!(after.state, "as_is");
        assert_eq!(after.device, "sdd");
        // Foreign probe must not leave an orphan mount.
        assert!(
            !mounter.is_mounted(&foreign),
            "RO foreign probe must unmount after reading marker"
        );
    }

    #[test]
    fn ejected_becomes_missing_when_unplugged_then_ready_on_replug() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", None), "Backup Drive")
            .unwrap();
        mgr.eject(&conn, &row.id).unwrap();

        mgr.reconcile(&conn, &[]).unwrap();
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "missing"
        );

        mgr.reconcile(&conn, &[replugged(&mounter, &row, "sdz")])
            .unwrap();
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "as_is"
        );
    }

    #[test]
    fn readonly_drive_is_marked_readonly_not_failed() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter, dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", None), "Backup Drive")
            .unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&row.mount_point).unwrap().permissions();
            perms.set_mode(0o555);
            std::fs::set_permissions(&row.mount_point, perms).unwrap();
            mgr.health_check(&conn).unwrap();
            assert_eq!(
                db::get_drive(&conn, &row.id).unwrap().unwrap().state,
                "readonly"
            );
            let mut perms = std::fs::metadata(&row.mount_point).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&row.mount_point, perms).unwrap();
        }
    }

    #[test]
    fn health_check_writes_a_probe_only_daily() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter, dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", None), "Probe Drive")
            .unwrap();
        assert!(mgr.write_probe_due(&row.id, "as_is"));
        let rows = db::list_drives(&conn).unwrap();
        assert!(mgr.health_probe_due(&rows));
        mgr.health_check(&conn).unwrap();
        assert!(!mgr.write_probe_due(&row.id, "as_is"));
        assert!(!mgr.health_probe_due(&rows));
        // A read-only drive is always probed, to see it recover.
        assert!(mgr.write_probe_due(&row.id, "readonly"));
        // A real write proves writability; it does not schedule a probe.
        crate::drives::ram_cache::note_drive_write(&row.id);
        assert!(!mgr.write_probe_due(&row.id, "as_is"));
        mgr.health_check(&conn).unwrap();
        assert!(!mgr.write_probe_due(&row.id, "as_is"));
        let old = std::time::Instant::now() - WRITE_PROBE_EVERY;
        mgr.write_probes.lock().unwrap().insert(row.id.clone(), old);
        assert!(mgr.write_probe_due(&row.id, "as_is"));
        assert!(!mount_is_read_only(Path::new(&row.mount_point)));
    }

    #[test]
    fn health_check_restores_writable_drive_from_readonly() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter, dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", None), "Backup Drive")
            .unwrap();
        db::set_drive_state(&conn, &row.id, "readonly").unwrap();
        mgr.health_check(&conn).unwrap();
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "as_is"
        );
    }

    #[test]
    fn remove_unplugged_forgets_db_row_without_marker() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter, dir);
        let row = mgr
            .adopt(&conn, &detected("sdz", None), "Backup Drive")
            .unwrap();
        let marker = crate::drives::drive_db::find_db_file(Path::new(&row.mount_point)).unwrap();
        assert!(marker.is_file());
        mgr.reconcile(&conn, &[]).unwrap();
        assert_eq!(
            db::get_drive(&conn, &row.id).unwrap().unwrap().state,
            "missing"
        );
        mgr.remove(&conn, &row.id).unwrap();
        assert!(db::get_drive(&conn, &row.id).unwrap().is_none());
        // The sticker stays on the real stick; here it is only hidden along
        // with the released mount.
        assert!(!marker.is_file());
    }

    #[test]
    fn reject_empty_label_without_touching_drive() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let err = mgr.adopt(&conn, &detected("sdz", None), "   ").unwrap_err();
        assert!(err.to_string().contains("name"));
        assert_eq!(mounter.mount_count(), 0);
    }

    fn iso_probe(disk: &str) -> Arc<MockFsProbe> {
        let probe = MockFsProbe::default();
        probe.disks.lock().unwrap().insert(
            disk.into(),
            vec![crate::drives::fsprobe::FsInfo {
                name: disk.into(),
                fs_type: "iso9660".into(),
                label: "LUNAINST".into(),
                size_bytes: 8_000_000_000,
            }],
        );
        Arc::new(probe)
    }

    #[test]
    fn installer_usb_inspect_sets_needs_setup() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let mgr = DriveManager::new_with_probe(mounter, root.path(), iso_probe("sdz"));
        let mut dev = detected("sdz", None);
        dev.fs_type = Some("iso9660".into());
        let inspection = mgr.inspect(&dev).unwrap();
        assert!(inspection.needs_setup);
        assert!(!inspection.writable);
    }

    #[test]
    fn a_blank_usb_stick_is_reported_as_needing_setup_and_is_not_added() {
        let mounter = shared_mock();
        *mounter.fail_mount.lock().unwrap() = true;
        let root = tempfile::tempdir().unwrap();
        let conn = db::open(&root.path().join("luna.db")).unwrap();
        let mgr = DriveManager::new_with_probe(
            mounter.clone(),
            root.path(),
            Arc::new(crate::drives::fsprobe::MockFsProbe::default()),
        );
        let mut dev = detected("sdz", None);
        dev.fs_type = None;
        // Nothing Luna can mount: looking inside says it needs setting up.
        let inspection = mgr.inspect(&dev).unwrap();
        assert!(inspection.needs_setup);
        assert!(inspection.readable);
        assert!(inspection.fs_type.is_none());
        assert!(mgr.peek(&dev).needs_setup);
        // Luna can't set it up, and says so plainly.
        let err = mgr.adopt(&conn, &dev, "New stick").unwrap_err();
        assert_eq!(err.to_string(), NEEDS_SETUP_MESSAGE);
        assert!(db::list_drives(&conn).unwrap().is_empty());
    }

    #[test]
    fn an_internal_disk_with_no_known_format_is_never_offered_for_setup() {
        let mounter = shared_mock();
        *mounter.fail_mount.lock().unwrap() = true;
        let root = tempfile::tempdir().unwrap();
        let mgr = DriveManager::new_with_probe(
            mounter,
            root.path(),
            Arc::new(crate::drives::fsprobe::MockFsProbe::default()),
        );
        let mut dev = detected("sdz", None);
        dev.fs_type = None;
        dev.usb = false;
        dev.removable = false;
        assert!(mgr.inspect(&dev).is_err());
        assert!(!mgr.peek(&dev).needs_setup);
    }

    #[test]
    fn installer_usb_adopt_is_refused_and_does_not_write() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new_with_probe(mounter.clone(), dir, iso_probe("sdz"));
        let mut dev = detected("sdz", None);
        dev.fs_type = Some("iso9660".into());
        let err = mgr.adopt(&conn, &dev, "Lexar USB Flash Drive").unwrap_err();
        assert_eq!(err.to_string(), NEEDS_SETUP_MESSAGE);
        assert!(db::list_drives(&conn).unwrap().is_empty());
    }

    fn luks_probe() -> Arc<MockFsProbe> {
        let probe = Arc::new(MockFsProbe::default());
        probe.disks.lock().unwrap().insert(
            "sdz".into(),
            vec![crate::drives::fsprobe::FsInfo {
                name: "sdz1".into(),
                fs_type: "crypto_LUKS".into(),
                label: String::new(),
                size_bytes: 8_000_000_000,
            }],
        );
        probe
    }

    #[test]
    fn an_encrypted_drive_is_reported_as_encrypted_and_is_not_added() {
        let root = tempfile::tempdir().unwrap();
        let conn = db::open(&root.path().join("luna.db")).unwrap();
        let mounter = shared_mock();
        let mgr = DriveManager::new_with_probe(mounter.clone(), root.path(), luks_probe());
        let dev = detected("sdz", None);
        let inspection = mgr.inspect(&dev).unwrap();
        assert!(inspection.encrypted && !inspection.needs_setup && !inspection.readable);
        let peek = mgr.peek(&dev);
        assert!(peek.encrypted && !peek.needs_setup);
        let err = mgr.adopt(&conn, &dev, "Vault").unwrap_err();
        assert_eq!(err.to_string(), ENCRYPTED_MESSAGE);
        assert!(db::list_drives(&conn).unwrap().is_empty());
        assert!(
            mounter.mounts.lock().unwrap().is_empty(),
            "a locked LUKS partition must never be mounted as a filesystem"
        );
        assert!(mgr.marker_ids_on_detected(&dev).is_empty());
        assert!(mgr.with_temp_ro_mount(&dev, |_| ()).is_none());
        assert!(mounter.mounts.lock().unwrap().is_empty());
    }

    #[test]
    fn ejecting_a_disconnected_encrypted_drive_closes_any_leftover_mapper() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let luks = Arc::new(crate::drives::crypt::luks::MockLuks::default());
        let mgr = DriveManager::new(shared_mock(), dir).with_luks(luks.clone());
        let id = Uuid::new_v4().to_string();
        db::upsert_drive(&conn, &id, "Vault", "missing", "ext4", "sdz", "").unwrap();
        db::set_drive_encrypted(&conn, &id, true).unwrap();
        luks.open.lock().unwrap().insert(id.clone());

        mgr.eject(&conn, &id).unwrap();

        assert!(!luks.is_open(&id), "the key must not outlive the eject");
        let row = db::get_drive(&conn, &id).unwrap().unwrap();
        assert_eq!(row.state, "missing");
        assert!(row.mount_point.is_empty());
        assert!(row.encrypted);
    }

    #[test]
    fn ejecting_an_encrypted_drive_with_a_stale_mount_path_closes_its_mapper() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let luks = Arc::new(crate::drives::crypt::luks::MockLuks::default());
        let mgr = DriveManager::new(shared_mock(), dir).with_luks(luks.clone());
        let id = Uuid::new_v4().to_string();
        let stale = dir.join("stale-mount").to_string_lossy().into_owned();
        db::upsert_drive(&conn, &id, "Vault", "as_is", "ext4", "sdz", &stale).unwrap();
        db::set_drive_encrypted(&conn, &id, true).unwrap();
        luks.open.lock().unwrap().insert(id.clone());

        mgr.eject(&conn, &id).unwrap();

        assert!(
            !luks.is_open(&id),
            "a stale path must not leave the key behind"
        );
        let row = db::get_drive(&conn, &id).unwrap().unwrap();
        assert_eq!(row.state, "missing");
        assert!(row.mount_point.is_empty());
    }

    #[test]
    fn removing_an_ejected_encrypted_drive_closes_any_leftover_mapper() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let luks = Arc::new(crate::drives::crypt::luks::MockLuks::default());
        let mgr = DriveManager::new(shared_mock(), dir).with_luks(luks.clone());
        let id = Uuid::new_v4().to_string();
        db::upsert_drive(&conn, &id, "Vault", "ejected", "ext4", "sdz", "").unwrap();
        db::set_drive_encrypted(&conn, &id, true).unwrap();
        luks.open.lock().unwrap().insert(id.clone());

        mgr.remove(&conn, &id).unwrap();

        assert!(!luks.is_open(&id));
        assert!(db::get_drive(&conn, &id).unwrap().is_none());
    }

    #[test]
    fn reconcile_never_unmounts_or_closes_an_open_encrypted_drive() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let luks = Arc::new(crate::drives::crypt::luks::MockLuks::default());
        let mounter = shared_mock();
        let mgr = DriveManager::new(mounter.clone(), dir).with_luks(luks.clone());
        let id = Uuid::new_v4().to_string();
        let mount = mgr.adopted_mount_point(&id);
        let mount_str = mount.to_string_lossy().into_owned();
        db::upsert_drive(&conn, &id, "Vault", "as_is", "ext4", "sdz", &mount_str).unwrap();
        db::set_drive_encrypted(&conn, &id, true).unwrap();
        luks.open.lock().unwrap().insert(id.clone());
        mounter.mount("m", &mount, false).unwrap();

        // A poll with no detected drives (or a sysfs hiccup) must leave the
        // open, mounted drive exactly as it is.
        mgr.reconcile(&conn, &[]).unwrap();

        assert!(
            luks.is_open(&id),
            "reconcile must never close a live mapper"
        );
        assert!(
            mounter.is_mounted(&mount),
            "reconcile must never unmount it"
        );
        assert!(mounter.unmounts.lock().unwrap().is_empty());
        let row = db::get_drive(&conn, &id).unwrap().unwrap();
        assert_eq!(row.state, "as_is");
        assert_eq!(row.mount_point, mount_str);
    }

    #[test]
    fn reconcile_keeps_an_open_and_mounted_encrypted_drive_after_its_mount_check_changes() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let luks = Arc::new(crate::drives::crypt::luks::MockLuks::default());
        let mounter = shared_mock();
        let mgr = DriveManager::new(mounter.clone(), dir).with_luks(luks.clone());
        let id = Uuid::new_v4().to_string();
        let mount = mgr.adopted_mount_point(&id);
        let mount_str = mount.to_string_lossy().into_owned();
        db::upsert_drive(&conn, &id, "Vault", "missing", "ext4", "sdz", "").unwrap();
        db::set_drive_encrypted(&conn, &id, true).unwrap();
        luks.open.lock().unwrap().insert(id.clone());
        mounter.mount("m", &mount, false).unwrap();
        db::update_drive_placement(&conn, &id, "sdz", Some(&mount_str), "missing").unwrap();

        mgr.reconcile(&conn, &[]).unwrap();

        let row = db::get_drive(&conn, &id).unwrap().unwrap();
        assert_eq!(
            row.state, "as_is",
            "a live open mount repairs the row state"
        );
        assert!(luks.is_open(&id));
        assert!(mounter.is_mounted(&mount));
    }

    #[test]
    fn reconcile_marks_a_closed_or_unmounted_encrypted_drive_disconnected_without_closing_it() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let luks = Arc::new(crate::drives::crypt::luks::MockLuks::default());
        let mounter = shared_mock();
        let mgr = DriveManager::new(mounter.clone(), dir).with_luks(luks.clone());
        let id = Uuid::new_v4().to_string();
        let mount = mgr.adopted_mount_point(&id);
        let mount_str = mount.to_string_lossy().into_owned();
        db::upsert_drive(&conn, &id, "Vault", "as_is", "ext4", "sdz", &mount_str).unwrap();
        db::set_drive_encrypted(&conn, &id, true).unwrap();
        // Mapper open but not mounted: reconcile records it disconnected and
        // does not touch the mapper (a failed mount check is never a close).
        luks.open.lock().unwrap().insert(id.clone());

        mgr.reconcile(&conn, &[detected("sdz", None)]).unwrap();

        let row = db::get_drive(&conn, &id).unwrap().unwrap();
        assert_eq!(row.state, "missing");
        assert!(row.mount_point.is_empty());
        assert!(luks.is_open(&id), "reconcile never closes an open mapper");
    }

    #[test]
    fn reconcile_rides_out_a_transient_unclear_mount_check_on_an_open_encrypted_drive() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let luks = Arc::new(crate::drives::crypt::luks::MockLuks::default());
        let mounter = shared_mock();
        let mgr = DriveManager::new(mounter.clone(), dir).with_luks(luks.clone());
        let id = Uuid::new_v4().to_string();
        let mount = mgr.adopted_mount_point(&id);
        let mount_str = mount.to_string_lossy().into_owned();
        db::upsert_drive(&conn, &id, "Vault", "as_is", "ext4", "sdz", &mount_str).unwrap();
        db::set_drive_encrypted(&conn, &id, true).unwrap();
        luks.open.lock().unwrap().insert(id.clone());
        mounter.mount("m", &mount, false).unwrap();

        for _ in 0..ENCRYPTED_UNCLEAR_LIMIT - 1 {
            mounter.unclear_mounts.lock().unwrap().insert(mount.clone());
            mgr.reconcile(&conn, &[]).unwrap();
            let row = db::get_drive(&conn, &id).unwrap().unwrap();
            assert_eq!(row.state, "as_is", "one stalled check must not disconnect");
            assert_eq!(row.mount_point, mount_str);
            assert!(mounter.is_mounted(&mount));
            assert!(luks.is_open(&id));
        }
        // A clear poll resets the counter; another unclear poll still rides out.
        mounter.unclear_mounts.lock().unwrap().clear();
        mgr.reconcile(&conn, &[]).unwrap();
        mounter.unclear_mounts.lock().unwrap().insert(mount.clone());
        mgr.reconcile(&conn, &[]).unwrap();
        let row = db::get_drive(&conn, &id).unwrap().unwrap();
        assert_eq!(row.state, "as_is");
        assert_eq!(row.mount_point, mount_str);
        assert!(mounter.unmounts.lock().unwrap().is_empty());
    }

    #[test]
    fn reconcile_disconnects_an_open_encrypted_drive_after_repeated_unclear_checks() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let luks = Arc::new(crate::drives::crypt::luks::MockLuks::default());
        let mounter = shared_mock();
        let mgr = DriveManager::new(mounter.clone(), dir).with_luks(luks.clone());
        let id = Uuid::new_v4().to_string();
        let mount = mgr.adopted_mount_point(&id);
        let mount_str = mount.to_string_lossy().into_owned();
        db::upsert_drive(&conn, &id, "Vault", "as_is", "ext4", "sdz", &mount_str).unwrap();
        db::set_drive_encrypted(&conn, &id, true).unwrap();
        luks.open.lock().unwrap().insert(id.clone());
        mounter.mount("m", &mount, false).unwrap();
        mounter.unclear_mounts.lock().unwrap().insert(mount.clone());

        for _ in 0..ENCRYPTED_UNCLEAR_LIMIT {
            mgr.reconcile(&conn, &[]).unwrap();
        }

        let row = db::get_drive(&conn, &id).unwrap().unwrap();
        assert_eq!(row.state, "missing");
        assert!(row.mount_point.is_empty());
        assert!(luks.is_open(&id), "reconcile never closes an open mapper");
        assert!(mounter.unmounts.lock().unwrap().is_empty());
    }

    #[test]
    fn reconcile_never_binds_a_closed_luks_stick_to_a_row_by_kernel_name() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let luks = Arc::new(crate::drives::crypt::luks::MockLuks::default());
        let mgr =
            DriveManager::new_with_probe(shared_mock(), dir, luks_probe()).with_luks(luks.clone());
        let id = Uuid::new_v4().to_string();
        db::upsert_drive(&conn, &id, "Vault", "missing", "ext4", "sdz", "").unwrap();
        db::set_drive_encrypted(&conn, &id, true).unwrap();

        // A closed LUKS stick now answers to the row's old kernel name `sdz`.
        // Reconcile must not revive the row: identity is proved only by
        // unlocking the physical drive with its password.
        mgr.reconcile(&conn, &[detected("sdz", None)]).unwrap();

        let row = db::get_drive(&conn, &id).unwrap().unwrap();
        assert_eq!(row.state, "missing");
        assert!(row.mount_point.is_empty());
        assert_eq!(luks.count("open"), 0, "reconcile never opens a container");
    }

    #[test]
    fn inspect_never_remounts_a_foreign_read_only_mount() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let mgr = DriveManager::new(mounter.clone(), root.path());
        let existing = root.path().join("ro-usb");
        std::fs::create_dir_all(&existing).unwrap();
        let mut dev = detected("sdz", existing.to_str());
        dev.mount_readonly = true;
        let inspection = mgr.inspect(&dev).unwrap();
        assert!(inspection.readable);
        assert!(!inspection.writable);
        assert!(
            mounter.remounts.lock().unwrap().is_empty(),
            "a mount Luna didn't make must not be remounted during inspect"
        );
    }

    #[test]
    fn mounted_points_covers_every_partition_of_a_disk() {
        let mounts = "/dev/sdz1 /mnt/one ext4 rw 0 0\n/dev/sdz2 /boot vfat rw 0 0\n/dev/sda1 / ext4 rw 0 0\n";
        assert_eq!(
            mounted_points_for_disk_in(mounts, "sdz"),
            [PathBuf::from("/mnt/one"), PathBuf::from("/boot")]
        );
        assert_eq!(
            mounted_points_for_disk_in(mounts, "nvme0n1"),
            Vec::<PathBuf>::new()
        );
        let multi = "/dev/mmcblk0p1 /a vfat rw 0 0\n/dev/mmcblk0p2 /b ext4 rw 0 0\n";
        assert_eq!(
            mounted_points_for_disk_in(multi, "mmcblk0"),
            [PathBuf::from("/a"), PathBuf::from("/b")]
        );
    }

    #[test]
    fn os_readonly_usb_is_remounted_writable() {
        let mounter = shared_mock();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let existing = dir.join("os-usb");
        std::fs::create_dir_all(&existing).unwrap();
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mgr = DriveManager::new(mounter.clone(), dir);
        let mut dev = detected("sdz", existing.to_str());
        dev.mount_readonly = true;
        let row = mgr.adopt(&conn, &dev, "Photos Drive").unwrap();
        assert_eq!(
            mounter.remounts.lock().unwrap().as_slice(),
            &[(existing.clone(), false)]
        );
        assert!(
            luna_core::marker::read_marker(Path::new(&row.mount_point))
                .unwrap()
                .is_some()
        );
    }
}

pub mod crypt;
pub mod detect;
pub mod drive_db;
pub mod flusher;
pub mod format;
pub mod fsck;
pub mod fsprobe;
pub mod fstrim;
pub mod layout;
pub mod mount;
pub mod ram_cache;
pub mod scrub;
pub mod smart;
pub mod summary;

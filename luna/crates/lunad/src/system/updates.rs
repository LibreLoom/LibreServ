//! System updates from the signed Luna feed (`luna/<channel>.json`).
//!
//! The feed format and its rules live in `luna_feed` (spec:
//! `infra/ci-source/internal/feed/README.md`). A luna release has one part,
//! `os`: a compressed slot image holding the whole system (lunad,
//! luna-console, cloudflared and the editor packs). New images are `.img.zst`;
//! older `.img.xz` releases still install. When its SHA256 differs from the
//! hash stored on LUNA_DATA, the image is decompressed onto the inactive A/B
//! slot (tryboot) and the box reboots into it.
//!
//! Nothing is installed onto the data partition: it holds data only. There is
//! no daemon-only update, because the daemon is part of the image.
//!
//! Apply is tap-to-update only — never silent.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::drives::mount::{MOUNT_TIMEOUT, UNMOUNT_TIMEOUT, run_bounded};

use luna_feed::{self as feed, FeedError, Part};

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

const DEFAULT_FEED_URL: &str = "https://gt.plainskill.net/LibreLoom/LibreServ/raw/branch/feeds";
const DEFAULT_CHANNEL: &str = "stable";
/// Release unit this updater follows (feed path `luna/<channel>.json`).
const UNIT: &str = "luna";
/// Channels the feed offers.
pub const CHANNELS: [&str; 2] = ["stable", "beta"];
const OS_HASH_FILE: &str = "os-image.sha256";
/// Written by `apply()` once an OS image is on the spare slot:
/// `hash slot boot-id version`. It becomes `os-image.sha256` only after the
/// new slot has booted and `luna-boot-ok` has confirmed that boot.
const OS_PENDING_FILE: &str = "os-image.pending";
/// `hash version` of an OS image whose slot did not boot; never re-flashed
/// automatically (the Admin can clear it to try again).
const OS_FAILED_FILE: &str = "os-image.failed";
/// Written by `luna-boot-ok` (OS image) once GRUB has been told this boot is
/// good: holds the kernel boot id. `/run` is empty again after every reboot.
const BOOT_OK_MARKER: &str = "/run/luna/boot-ok";
/// Newest feed seen per unit + channel (replay protection and hash chain).
const FEED_SEEN_FILE: &str = "update-feed-seen.json";

/// The last accepted feed for one unit + channel. `published` is the old
/// replay date; `seq` and `digest` extend it into an append-only chain.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct FeedSeen {
    #[serde(default)]
    pub published: String,
    #[serde(default)]
    pub seq: u64,
    #[serde(default)]
    pub digest: String,
}
/// 2026-11-01T00:00:00Z, before this build existed: a clock reading earlier
/// is certainly wrong (an unset or drained RTC) and is not trusted to judge
/// feed dates. See [`FeedDates`].
const CLOCK_FLOOR_SECS: u64 = 1_793_491_200;
/// How far past "now" a feed's `published` may be: room for a slow RTC.
const FEED_CLOCK_SKEW_SECS: u64 = 24 * 3600;
/// OS slot images are streamed to disk, never held in RAM. Cap (on the
/// decompressed image) matches the 2048 MiB A/B slot plus a little headroom.
const OS_IMAGE_MAX_BYTES: u64 = 2304 * 1024 * 1024;

/// Committed Luna release key (`keys/luna-feed.pub`): ML-DSA-65 and
/// SLH-DSA-SHA2-256s. This is Luna’s production trust root (separate from Sol).
const PINNED_PUB: &str = include_str!("../../../../../keys/luna-feed.pub");

/// Meta-table key for the persisted update-source settings.
const SETTINGS_META_KEY: &str = "updates_config";
/// A public key is one short base64 line; a config blob is bounded so a bad
/// save can never bloat the DB.
const MAX_PUB_TEXT_BYTES: usize = 16 * 1024;
const MAX_KEYS: usize = 8;

#[derive(Debug, thiserror::Error, Clone, PartialEq, Eq)]
pub enum UpdateError {
    /// No answer, a dropped download, or every download address failed
    /// (which includes error answers from the server).
    #[error(
        "Luna couldn't download from the update server. Check that this Luna is online, then try again."
    )]
    Unreachable,
    #[error("No updates have been published on this channel yet.")]
    NoFeed,
    #[error("No Luna software update is waiting.")]
    NoneAvailable,
    #[error("That update file looks damaged. Nothing was installed.")]
    Checksum,
    #[error(
        "That update is missing the signature Luna uses to confirm it's genuine. Nothing was installed."
    )]
    MissingSignature,
    #[error("That update could not be verified. Nothing was installed.")]
    BadSignature,
    #[error(
        "That update list is meant for a different product or channel, or is not readable. Nothing was installed."
    )]
    BadFeed,
    #[error(
        "That update list comes from newer software than this Luna understands. Nothing was installed."
    )]
    UnknownFormat,
    #[error(
        "That update list is older than one Luna has already seen, so it was ignored. Nothing was installed."
    )]
    Replayed,
    #[error(
        "That update list is dated later than this Luna's clock, so it was ignored. Nothing was installed."
    )]
    FutureDated,
    #[error("That update has no software for this Luna. Nothing was installed.")]
    MissingPart,
    /// The download needs more free space than the data disk has. The message
    /// names the two numbers so the Admin knows how much to free.
    #[error("{0}")]
    NoSpace(String),
    #[error("{0}")]
    Other(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub release_notes: String,
    pub checksum: String,
    pub binary_name: String,
    /// True when applying will (or did) write an OS slot and reboot the box.
    #[serde(default)]
    pub reboot_required: bool,
    /// The feed's version is newer than the running one. Absent = newer.
    #[serde(default = "true_value")]
    pub feed_is_newer: bool,
    /// The offer follows a change of update source: this build is what the
    /// source the Admin set publishes, not necessarily an upgrade. Stays set
    /// while that source still offers the same build (until it's installed).
    #[serde(default)]
    pub from_new_source: bool,
}

fn true_value() -> bool {
    true
}

/// The compiled-in release key as it is stored and compared: `include_str!`
/// keeps the file's trailing newline, and a newline must never make the built-in
/// key look like a custom one.
fn pinned_key() -> String {
    PINNED_PUB.trim().to_string()
}

/// True when these trusted keys are exactly the compiled-in release key.
/// Whitespace is ignored, so a source saved before keys were normalized still
/// counts as the default.
fn is_default_keys(keys: &[String]) -> bool {
    keys.len() == 1 && keys[0].trim() == PINNED_PUB.trim()
}

pub trait HttpGet: Send + Sync {
    fn get(&self, url: &str) -> Result<(u16, Vec<u8>), UpdateError>;

    /// Open a (possibly huge) body to stream from. Anything but a 200 is an
    /// error. The default buffers `get`; production streams.
    fn open(&self, url: &str) -> std::io::Result<Box<dyn Read>> {
        let (status, bytes) = self.get(url).map_err(std::io::Error::other)?;
        if status != 200 {
            return Err(std::io::Error::other(format!("status {status}")));
        }
        Ok(Box::new(std::io::Cursor::new(bytes)))
    }
}

pub trait Installer: Send + Sync {
    /// `bytes` is the whole compressed slot image as published.
    fn install_os_image(&self, bytes: &[u8]) -> Result<(), UpdateError> {
        let _ = bytes;
        Err(UpdateError::Other(
            "This Luna cannot apply an OS image update here.".into(),
        ))
    }

    /// Prepare the inactive A/B partition, without changing boot selection.
    /// Activation happens only after the pending record has been persisted.
    fn install_os_image_file(&self, path: &Path) -> Result<(), UpdateError> {
        let bytes = std::fs::read(path).map_err(|e| UpdateError::Other(e.to_string()))?;
        self.install_os_image(&bytes)
    }

    /// Persist the pending update before making it eligible to boot.
    fn activate_os_image(&self, hash: &str, version: &str) -> Result<(), UpdateError> {
        self.mark_os_pending(hash, version)
    }

    /// Where update downloads are staged. `/tmp` is a small tmpfs on the
    /// appliance — nowhere near big enough for an OS slot image — so
    /// production stages on the data partition.
    fn staging_dir(&self) -> PathBuf {
        std::env::temp_dir()
    }

    fn read_os_hash(&self) -> Option<String> {
        None
    }
    fn write_os_hash(&self, _hash: &str) -> Result<(), UpdateError> {
        Ok(())
    }

    /// The OS image just written to the spare slot is waiting for its first
    /// boot. Its hash becomes the installed hash only once that slot boots.
    fn mark_os_pending(&self, _hash: &str, _version: &str) -> Result<(), UpdateError> {
        Ok(())
    }
    /// Hash of the image waiting for its first boot, if any.
    fn read_os_pending(&self) -> Option<String> {
        None
    }
    /// Hash of an image that was flashed but did not boot (the box fell back).
    fn read_os_failed(&self) -> Option<String> {
        None
    }
    /// Version of the image that was flashed but did not boot, when known.
    fn read_os_failed_version(&self) -> Option<String> {
        None
    }
    /// Forget the failed image so it is offered again.
    fn clear_os_failed(&self) -> Result<(), UpdateError> {
        Ok(())
    }
    /// Settle a pending OS image as booted or failed. Safe to call often:
    /// it does nothing until the boot has a verdict.
    fn settle_os_boot(&self) {}

    /// Newest feed already seen for this unit + channel.
    fn read_feed_seen(&self, _unit: &str, _channel: &str) -> Option<FeedSeen> {
        None
    }
    fn write_feed_seen(
        &self,
        _unit: &str,
        _channel: &str,
        _seen: &FeedSeen,
    ) -> Result<(), UpdateError> {
        Ok(())
    }
}

/// ureq 3 has no timeout by default; a wedged connection would hang the
/// update thread for good. Feeds and signatures are small.
const API_TIMEOUT: Duration = Duration::from_secs(30);
/// An OS image is hundreds of megabytes: the clock covers the whole download,
/// so it allows a slow home connection while still ending a stuck one.
const IMAGE_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(2 * 60 * 60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

pub struct UreqHttp;

impl HttpGet for UreqHttp {
    fn get(&self, url: &str) -> Result<(u16, Vec<u8>), UpdateError> {
        let max = crate::budget::limits().update_download_bytes;
        let resp = ureq::get(url)
            .config()
            .timeout_global(Some(API_TIMEOUT))
            .timeout_connect(Some(CONNECT_TIMEOUT))
            .http_status_as_error(false)
            .build()
            .call()
            .map_err(|_| UpdateError::Unreachable)?;
        let status = resp.status().as_u16();
        let mut body = Vec::new();
        let mut reader = resp.into_body().into_reader();
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = reader
                .read(&mut buf)
                .map_err(|_| UpdateError::Unreachable)?;
            if n == 0 {
                break;
            }
            if (body.len() as u64) + (n as u64) > max {
                return Err(UpdateError::Other(
                    "That update file is too large for the free memory on this Luna.".into(),
                ));
            }
            body.extend_from_slice(&buf[..n]);
        }
        Ok((status, body))
    }

    fn open(&self, url: &str) -> std::io::Result<Box<dyn Read>> {
        let resp = ureq::get(url)
            .config()
            .timeout_global(Some(IMAGE_DOWNLOAD_TIMEOUT))
            .timeout_connect(Some(CONNECT_TIMEOUT))
            .timeout_recv_response(Some(API_TIMEOUT))
            .build()
            .call()
            .map_err(|e| std::io::Error::other(e.to_string()))?;
        Ok(Box::new(resp.into_body().into_reader()))
    }
}

/// Install OS images into the inactive A/B slot.
///
/// Nothing else is installed: lunad itself, cloudflared and the editor packs
/// all live in the OS image, so an update is an image update.
pub struct DataDirInstaller {
    pub data_dir: PathBuf,
}

impl DataDirInstaller {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
        }
    }

    fn hash_path(&self) -> PathBuf {
        self.data_dir.join(OS_HASH_FILE)
    }
}

impl Installer for DataDirInstaller {
    fn install_os_image_file(&self, src: &Path) -> Result<(), UpdateError> {
        let (part, inactive) = inactive_slot_device()?;
        // The image is written straight onto the partition, so its cap is the
        // space that partition really has, not a guess: an image built larger
        // than the slot must fail before it overwrites the spare system.
        let slot_bytes = device_size_bytes(&part)
            .filter(|bytes| *bytes > 0)
            .unwrap_or(OS_IMAGE_MAX_BYTES)
            .min(OS_IMAGE_MAX_BYTES);
        // Preparation never changes the boot selection. Even a cut-short write
        // leaves the running system selected for the next boot.
        prepare_os_slot(&RealSlotOps, &part, inactive, || {
            decompress_image_streaming(src, &part, slot_bytes)
        })
    }

    fn activate_os_image(&self, hash: &str, version: &str) -> Result<(), UpdateError> {
        let (_, inactive) = inactive_slot_device()?;
        // Repair and render the startup menu before recording pending intent.
        // These steps can fail without changing the selected slot, and a stale
        // pending record would suppress retries for an image that never booted.
        let esp = prepare_boot_menu()?;
        let tryboot = PreparedTryboot::prepare(&esp.path, inactive)?;
        activate_prepared_image(
            || self.mark_os_pending(hash, version),
            || match tryboot.commit() {
                Ok(()) => Ok(()),
                Err(TrybootCommitError::BeforeCommit(error)) => {
                    if let Err(cleanup) = self.clear_os_pending() {
                        tracing::warn!(error = %cleanup, "could not clear uncommitted update state");
                        return Err(UpdateError::Other(
                            "Luna couldn't clear the unfinished update state. Restart Luna before trying again."
                                .into(),
                        ));
                    }
                    Err(error)
                }
                Err(TrybootCommitError::AfterCommit(error)) => {
                    tracing::warn!(
                        error = %error,
                        "the new slot is selected but its boot state could not be flushed; restart required"
                    );
                    Ok(())
                }
            },
        )
    }

    fn staging_dir(&self) -> PathBuf {
        self.data_dir.join("updates")
    }

    fn read_os_hash(&self) -> Option<String> {
        std::fs::read_to_string(self.hash_path())
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    fn write_os_hash(&self, hash: &str) -> Result<(), UpdateError> {
        std::fs::create_dir_all(&self.data_dir).map_err(|e| UpdateError::Other(e.to_string()))?;
        write_atomic(&self.hash_path(), &format!("{hash}\n"))
    }

    fn mark_os_pending(&self, hash: &str, version: &str) -> Result<(), UpdateError> {
        let active = active_slot_letter()?;
        let slot = if active == 'A' { 'B' } else { 'A' };
        let boot_id = current_boot_id();
        if boot_id.is_empty() {
            return Err(UpdateError::Other(
                "Luna couldn't record this startup, so the update was not activated.".into(),
            ));
        }
        let line = format!("{hash} {slot} {boot_id} {version}\n");
        std::fs::create_dir_all(&self.data_dir).map_err(|e| UpdateError::Other(e.to_string()))?;
        write_atomic(&self.data_dir.join(OS_PENDING_FILE), &line)
    }

    fn read_os_pending(&self) -> Option<String> {
        read_pending(&self.data_dir).map(|p| p.hash)
    }

    fn read_os_failed(&self) -> Option<String> {
        read_failed(&self.data_dir).map(|f| f.0)
    }

    fn read_os_failed_version(&self) -> Option<String> {
        read_failed(&self.data_dir).and_then(|f| f.1)
    }

    fn clear_os_failed(&self) -> Result<(), UpdateError> {
        match std::fs::remove_file(self.data_dir.join(OS_FAILED_FILE)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(UpdateError::Other(e.to_string())),
        }
    }

    fn settle_os_boot(&self) {
        let boot_id = current_boot_id();
        let booted = active_slot_letter().ok();
        let boot_ok = boot_ok_confirmed(Path::new(BOOT_OK_MARKER), &boot_id);
        match self.settle_pending(booted, &boot_id, boot_ok) {
            Settle::Booted => tracing::info!("the new operating system booted; update recorded"),
            Settle::FellBack => tracing::warn!(
                "the new operating system did not start and Luna went back; it won't retry that image on its own"
            ),
            Settle::Nothing | Settle::SameBoot | Settle::Unconfirmed => {}
        }
    }

    fn read_feed_seen(&self, unit: &str, channel: &str) -> Option<FeedSeen> {
        let raw = std::fs::read_to_string(self.data_dir.join(FEED_SEEN_FILE)).ok()?;
        let map: std::collections::BTreeMap<String, FeedSeen> = serde_json::from_str(&raw).ok()?;
        map.get(&format!("{unit}/{channel}")).cloned()
    }

    fn write_feed_seen(
        &self,
        unit: &str,
        channel: &str,
        seen: &FeedSeen,
    ) -> Result<(), UpdateError> {
        let path = self.data_dir.join(FEED_SEEN_FILE);
        let mut map: std::collections::BTreeMap<String, FeedSeen> = std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        map.insert(format!("{unit}/{channel}"), seen.clone());
        std::fs::create_dir_all(&self.data_dir).map_err(|e| UpdateError::Other(e.to_string()))?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec(&map).unwrap_or_default())
            .map_err(|e| UpdateError::Other(e.to_string()))?;
        std::fs::rename(&tmp, &path).map_err(|e| UpdateError::Other(e.to_string()))?;
        Ok(())
    }
}

/// What `settle_pending` decided.
#[derive(Debug, PartialEq, Eq)]
enum Settle {
    Nothing,
    /// Still the boot that wrote the image: no verdict yet.
    SameBoot,
    /// On the new slot, but `luna-boot-ok` hasn't confirmed this boot yet.
    Unconfirmed,
    Booted,
    FellBack,
}

struct Pending {
    hash: String,
    slot: char,
    boot_id: String,
    version: String,
}

/// `(hash, version)` of the image that did not boot.
fn read_failed(data_dir: &Path) -> Option<(String, Option<String>)> {
    let text = read_trimmed(&data_dir.join(OS_FAILED_FILE))?;
    let mut it = text.split_whitespace();
    let hash = it.next()?.to_string();
    Some((hash, it.next().map(str::to_string)))
}

/// Has `luna-boot-ok` confirmed the boot with this id? The marker lives in
/// `/run`, so an old one never survives a reboot; the id check is belt and
/// braces.
fn boot_ok_confirmed(marker: &Path, boot_id: &str) -> bool {
    !boot_id.is_empty() && read_trimmed(marker).as_deref() == Some(boot_id)
}

fn read_trimmed(path: &Path) -> Option<String> {
    std::fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn read_pending(data_dir: &Path) -> Option<Pending> {
    let text = read_trimmed(&data_dir.join(OS_PENDING_FILE))?;
    let mut it = text.split_whitespace();
    let hash = it.next()?.to_string();
    let slot = match it.next()? {
        "A" => 'A',
        "B" => 'B',
        _ => return None,
    };
    let boot_id = it.next()?.to_string();
    let version = it.next().unwrap_or_default().to_string();
    Some(Pending {
        hash,
        slot,
        boot_id,
        version,
    })
}

/// Write, flush, replace, and flush the containing directory. Rename alone
/// does not make the new contents or the directory entry durable after power loss.
fn write_atomic(path: &Path, text: &str) -> Result<(), UpdateError> {
    replace_durable(path, |tmp| std::fs::write(tmp, text).map_err(update_io))
}

fn update_io(e: std::io::Error) -> UpdateError {
    UpdateError::Other(e.to_string())
}

/// Prepare a replacement beside the live file. Failed preparation leaves the
/// live file untouched; after rename, an error must be treated as an uncertain
/// commit (callers must retain the pending update record).
fn replace_durable(
    path: &Path,
    prepare: impl FnOnce(&Path) -> Result<(), UpdateError>,
) -> Result<(), UpdateError> {
    let parent = path
        .parent()
        .ok_or_else(|| UpdateError::Other("The update state has no containing folder.".into()))?;
    let tmp = tempfile::NamedTempFile::new_in(parent).map_err(update_io)?;
    prepare(tmp.path())?;
    std::fs::File::open(tmp.path())
        .and_then(|file| file.sync_all())
        .map_err(update_io)?;
    tmp.persist(path).map_err(|e| update_io(e.error))?;
    std::fs::File::open(parent)
        .and_then(|dir| dir.sync_all())
        .map_err(update_io)
}

/// The ordering is deliberate: a failed state write must never arm tryboot;
/// a failed/uncertain boot-state commit must keep the durable pending record.
fn activate_prepared_image(
    persist_pending: impl FnOnce() -> Result<(), UpdateError>,
    arm: impl FnOnce() -> Result<(), UpdateError>,
) -> Result<(), UpdateError> {
    persist_pending()?;
    arm()
}

fn current_boot_id() -> String {
    std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

/// Free bytes on the filesystem holding `path`, or `None` when the platform or
/// the path cannot report it. Used to refuse a download that cannot fit and
/// would otherwise fill the data disk while it fails.
#[cfg(unix)]
fn free_space_bytes(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: `st` is zeroed storage for statvfs to fill, and `c` is a live
    // NUL-terminated path for the duration of the call.
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    let fragment = if st.f_frsize > 0 {
        st.f_frsize as u64
    } else {
        st.f_bsize as u64
    };
    Some((st.f_bavail as u64).saturating_mul(fragment))
}

#[cfg(not(unix))]
fn free_space_bytes(_path: &Path) -> Option<u64> {
    None
}

/// The size of a block device in bytes, or `None` when it cannot be read.
/// The appliance ships `blockdev`; a dev copy without it keeps the fixed cap.
fn device_size_bytes(dev: &Path) -> Option<u64> {
    let mut cmd = crate::sandbox::hardened_tool("blockdev");
    cmd.arg("--getsize64").arg(dev);
    let out = run_bounded(&mut cmd, Duration::from_secs(10)).ok()?;
    if !out.status.success() {
        return None;
    }
    std::str::from_utf8(&out.stdout).ok()?.trim().parse().ok()
}

impl DataDirInstaller {
    fn clear_os_pending(&self) -> Result<(), UpdateError> {
        let path = self.data_dir.join(OS_PENDING_FILE);
        match std::fs::remove_file(&path) {
            Ok(()) => std::fs::File::open(&self.data_dir)
                .and_then(|dir| dir.sync_all())
                .map_err(update_io),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(UpdateError::Other(error.to_string())),
        }
    }

    /// Decide what happened to an OS image written before the last reboot.
    /// `booted` is the slot this boot came from (`None` when unknown, which
    /// gives no verdict). A different boot on the new slot means the image
    /// works once `luna-boot-ok` has confirmed it (`boot_ok`; GRUB only keeps
    /// a tryboot slot after that, so lunad must not outrun it): its hash
    /// becomes the installed one. A different boot on the old
    /// slot means GRUB fell back: the hash is remembered as failed so the same
    /// image is not flashed again and again.
    fn settle_pending(&self, booted: Option<char>, boot_id: &str, boot_ok: bool) -> Settle {
        let Some(p) = read_pending(&self.data_dir) else {
            return Settle::Nothing;
        };
        if p.boot_id == boot_id {
            return Settle::SameBoot;
        }
        let Some(booted) = booted else {
            return Settle::Nothing;
        };
        let pending = self.data_dir.join(OS_PENDING_FILE);
        if booted == p.slot {
            if !boot_ok {
                return Settle::Unconfirmed;
            }
            if self.write_os_hash(&p.hash).is_err() {
                tracing::warn!(
                    "the new operating system booted but Luna could not record its image"
                );
                return Settle::Nothing;
            }
            let _ = std::fs::remove_file(self.data_dir.join(OS_FAILED_FILE));
            let _ = std::fs::remove_file(&pending);
            Settle::Booted
        } else {
            if write_atomic(
                &self.data_dir.join(OS_FAILED_FILE),
                &format!("{} {}\n", p.hash, p.version),
            )
            .is_err()
            {
                return Settle::Nothing;
            }
            let _ = std::fs::remove_file(&pending);
            Settle::FellBack
        }
    }
}

/// The steps that touch a real disk or run a tool, so the order they run in
/// can be tested without either.
trait SlotOps {
    fn read_uuid(&self, part: &Path) -> Result<String, UpdateError>;
    /// The filesystem ID GRUB looks the slot up by. Normally what the slot
    /// carries now, but after an interrupted update the slot holds half of a new
    /// image with a different ID, so the boot menu's own record is the truth.
    fn pinned_uuid(&self, slot: char, part: &Path) -> Result<String, UpdateError> {
        let _ = slot;
        self.read_uuid(part)
    }
    fn check_fs(&self, part: &Path) -> Result<(), UpdateError>;
    fn set_uuid(&self, part: &Path, uuid: &str) -> Result<(), UpdateError>;
    fn set_label(&self, part: &Path, label: &str);
    fn sync_slot(&self, part: &Path) -> Result<(), UpdateError>;
}

struct RealSlotOps;

/// e2fsck exits 0 (clean) or 1 (fixed something) on success.
fn fsck_succeeded(code: Option<i32>) -> bool {
    matches!(code, Some(0 | 1))
}

impl SlotOps for RealSlotOps {
    fn read_uuid(&self, part: &Path) -> Result<String, UpdateError> {
        read_ext4_uuid(part)
    }

    fn pinned_uuid(&self, slot: char, part: &Path) -> Result<String, UpdateError> {
        if let Ok(esp) = find_esp_mount_or_temp()
            && let Ok(cfg) = std::fs::read_to_string(esp.path.join("grub/grub.cfg"))
            && let Some(uuid) = pinned_uuid_from_grub_cfg(&cfg, slot)
        {
            return Ok(uuid);
        }
        self.read_uuid(part)
    }

    fn check_fs(&self, part: &Path) -> Result<(), UpdateError> {
        let status = Command::new("e2fsck").arg("-fy").arg(part).status();
        match status {
            Ok(s) if fsck_succeeded(s.code()) => Ok(()),
            _ => Err(UpdateError::Other(
                "The new operating system didn't pass its disk check, so Luna won't switch to it."
                    .into(),
            )),
        }
    }

    fn set_uuid(&self, part: &Path, uuid: &str) -> Result<(), UpdateError> {
        match Command::new("tune2fs").arg("-U").arg(uuid).arg(part).status() {
            Ok(s) if s.success() => Ok(()),
            _ => Err(UpdateError::Other(
                "Luna couldn't prepare the new operating system for startup, so it won't switch to it."
                    .into(),
            )),
        }
    }

    fn set_label(&self, part: &Path, label: &str) {
        let _ = Command::new("e2label").arg(part).arg(label).status();
    }

    fn sync_slot(&self, part: &Path) -> Result<(), UpdateError> {
        std::fs::File::open(part)
            .and_then(|file| file.sync_all())
            .map_err(update_io)
    }
}

/// The slot's filesystem ID, as the boot menu records it. The slot is started by
/// partition label (`root=PARTLABEL=`), so the menu carries the filesystem ID
/// beside the slot it belongs to, under `luna.fsuuid=`. A menu written by an
/// older installer names it in `root=UUID=` instead; both are read.
fn pinned_uuid_from_grub_cfg(cfg: &str, slot: char) -> Option<String> {
    let marker = format!("luna.slot={slot}");
    let id_after = |line: &str, key: &str| -> Option<String> {
        let rest = line.split(key).nth(1)?;
        let id: String = rest
            .chars()
            .take_while(|c| c.is_ascii_hexdigit() || *c == '-')
            .collect();
        (id.len() == 36).then_some(id)
    };
    cfg.lines()
        .filter(|l| l.contains(&marker))
        .find_map(|l| id_after(l, "luna.fsuuid=").or_else(|| id_after(l, "root=UUID=")))
}

/// Read the filesystem UUID from an ext4 superblock (1024 bytes in; magic at
/// +0x38, UUID at +0x68), formatted the way `tune2fs -U` takes it. Refuses
/// anything that isn't ext2/3/4 so a blank or foreign slot is never guessed at.
fn read_ext4_uuid(dev: &Path) -> Result<String, UpdateError> {
    use std::io::{Seek, SeekFrom};
    let fail = || {
        UpdateError::Other(
            "Luna couldn't read the spare OS slot's ID, so nothing was installed.".into(),
        )
    };
    let mut f = std::fs::File::open(dev).map_err(|_| fail())?;
    let mut sb = [0u8; 0x78];
    f.seek(SeekFrom::Start(1024)).map_err(|_| fail())?;
    f.read_exact(&mut sb).map_err(|_| fail())?;
    if sb[0x38..0x3a] != [0x53, 0xEF] {
        return Err(fail());
    }
    let u = &sb[0x68..0x78];
    if u.iter().all(|b| *b == 0) {
        return Err(fail());
    }
    let h: String = u.iter().map(|b| format!("{b:02x}")).collect();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    ))
}

/// Prepare and flush the spare slot; boot selection is a separate commit.
///
/// Each image build has its own random filesystem UUID, but GRUB finds the
/// slots by the UUIDs pinned at install time. So the slot's UUID is read
/// before anything is written, and put back after the check.
fn prepare_os_slot(
    ops: &dyn SlotOps,
    part: &Path,
    inactive: char,
    write: impl FnOnce() -> Result<(), UpdateError>,
) -> Result<(), UpdateError> {
    let uuid = ops.pinned_uuid(inactive, part)?;
    write()?;
    ops.check_fs(part)?;
    ops.set_uuid(part, &uuid)?;
    ops.set_label(part, &format!("LUNA_{inactive}"));
    ops.sync_slot(part)
}

/// Decompress the slot image at `src` into `dest` (the inactive slot) as a
/// stream: nothing but small buffers (plus the decoder's window) sits in RAM.
/// Refuses to write more than `max_bytes`, so a crafted file cannot balloon
/// past the slot. New images are zstd; xz stays readable so an older release
/// asset or a saved feed can still be installed.
fn decompress_image_streaming(src: &Path, dest: &Path, max_bytes: u64) -> Result<(), UpdateError> {
    let io = |e: std::io::Error| UpdateError::Other(e.to_string());
    let mut input =
        std::io::BufReader::with_capacity(256 * 1024, std::fs::File::open(src).map_err(io)?);
    // read_exact, not fill_buf: a short read from a network or FUSE-backed
    // image must not turn a valid image into a mystery refusal.
    let mut magic = [0u8; 4];
    if input.read_exact(&mut magic).is_err() {
        return Err(UpdateError::Other(
            "The operating-system update could not be unpacked. Nothing was installed.".into(),
        ));
    }
    let rest = std::io::Cursor::new(magic).chain(input);
    let reader: Box<dyn Read> = if magic == [0x28, 0xb5, 0x2f, 0xfd] {
        Box::new(zstd::stream::read::Decoder::new(rest).map_err(io)?)
    } else if magic.starts_with(&[0xfd, 0x37, 0x7a, 0x58]) {
        Box::new(lzma_rust2::XzReader::new(rest, false))
    } else {
        return Err(UpdateError::Other(
            "The operating-system update could not be unpacked. Nothing was installed.".into(),
        ));
    };
    let mut reader = reader.take(max_bytes.saturating_add(1));
    let mut output = std::fs::File::create(dest).map_err(io)?;
    let mut buf = vec![0u8; 256 * 1024];
    let mut written: u64 = 0;
    loop {
        let n = reader.read(&mut buf).map_err(|_| {
            UpdateError::Other(
                "The operating-system update could not be unpacked. Nothing was installed.".into(),
            )
        })?;
        if n == 0 {
            break;
        }
        written += n as u64;
        if written > max_bytes {
            return Err(UpdateError::Other(
                "The operating-system update is larger than the space set aside for it. Nothing was installed."
                    .into(),
            ));
        }
        output.write_all(&buf[..n]).map_err(io)?;
    }
    output.sync_all().map_err(io)?;
    Ok(())
}

/// The A/B slot this boot came from. Missing `luna.slot=` is an error,
/// never a guess: picking 'A' blind would overwrite the running system.
fn active_slot_letter() -> Result<char, UpdateError> {
    let cmdline = std::fs::read_to_string("/proc/cmdline").unwrap_or_default();
    for token in cmdline.split_whitespace() {
        if let Some(slot) = token.strip_prefix("luna.slot=") {
            return match slot {
                "A" => Ok('A'),
                "B" => Ok('B'),
                _ => Err(UpdateError::Other(
                    "Luna can't tell which operating-system slot it booted from, so it won't touch the disks.".into(),
                )),
            };
        }
    }
    Err(UpdateError::Other(
        "This Luna did not boot from an OS slot, so an operating-system update can't be written here.".into(),
    ))
}

fn inactive_slot_device() -> Result<(PathBuf, char), UpdateError> {
    let active = active_slot_letter()?;
    let inactive = if active == 'A' { 'B' } else { 'A' };
    // GPT partition names, never filesystem LABELs — a removable drive can
    // carry a forged label and win a LABEL= lookup.
    let dev = resolve_partlabel(&format!("LUNA_{inactive}")).ok_or_else(|| {
        UpdateError::Other("Luna couldn't find the spare OS slot to write the update.".into())
    })?;
    ensure_on_boot_disk(&dev)?;
    Ok((dev, inactive))
}

/// Resolve a GPT partition name (PARTLABEL) to its device node.
/// `/dev/disk/by-partlabel` only exists under udev; `findfs`/`blkid` cover
/// the mdev-based Luna OS.
fn resolve_partlabel(partlabel: &str) -> Option<PathBuf> {
    let by = PathBuf::from(format!("/dev/disk/by-partlabel/{partlabel}"));
    let key = format!("PARTLABEL={partlabel}");
    block_device(&by)
        .or_else(|| lookup_device("findfs", &[&key]))
        .or_else(|| lookup_device("blkid", &["-t", &key, "-o", "device"]))
}

pub(super) fn lookup_device(tool: &str, args: &[&str]) -> Option<PathBuf> {
    block_device(Path::new(&probe_device(tool, args)?))
}

fn block_device(path: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::FileTypeExt;

    if !path.starts_with("/dev") {
        return None;
    }
    let path = path.canonicalize().ok()?;
    if path.starts_with("/dev") && path.metadata().ok()?.file_type().is_block_device() {
        return Some(path);
    }
    None
}

/// Run the system lookup with lunad's device access and a scrubbed environment.
fn probe_device(tool: &str, args: &[&str]) -> Option<String> {
    let mut command = crate::sandbox::hardened(Path::new(tool));
    command.env("BLKID_FILE", "/dev/null");
    let output = run_bounded(command.args(args), Duration::from_secs(10)).ok()?;
    let value = std::str::from_utf8(&output.stdout).ok()?.trim();
    if output.status.success() && !value.is_empty() && !value.chars().any(char::is_control) {
        Some(value.to_owned())
    } else {
        None
    }
}

/// True when `dev` is the GPT partition named `partlabel`.
pub(crate) fn device_has_partlabel(dev: &str, partlabel: &str) -> bool {
    let Some(dev) = block_device(Path::new(dev)) else {
        return false;
    };
    let by = PathBuf::from(format!("/dev/disk/by-partlabel/{partlabel}"));
    if block_device(&by).as_ref() == Some(&dev) {
        return true;
    }
    dev.to_str().is_some_and(|dev| {
        probe_device("blkid", &["-o", "value", "-s", "PARTLABEL", "--", dev]).as_deref()
            == Some(partlabel)
    })
}

/// The device backing `/`, canonicalized (mounts may name a by-uuid link).
///
/// sysfs answers first: a root mounted by PARTLABEL has no device name in
/// the mounts table (`/dev/root`), and the updater could otherwise not tell
/// which disk Luna runs from at all.
fn root_mount_device() -> Option<PathBuf> {
    if let Some(name) = crate::drives::detect::root_block_device() {
        let dev = Path::new("/dev").join(&name);
        if dev.exists() {
            return Some(std::fs::canonicalize(&dev).unwrap_or(dev));
        }
    }
    let mounts = std::fs::read_to_string("/proc/self/mounts").ok()?;
    for line in mounts.lines() {
        let mut fields = line.split_whitespace();
        let (Some(dev), Some(point)) = (fields.next(), fields.next()) else {
            continue;
        };
        if point == "/" {
            return Some(std::fs::canonicalize(dev).unwrap_or_else(|_| PathBuf::from(dev)));
        }
    }
    None
}

/// The disk a block device lives on: itself for a whole-disk device, else
/// its parent (`sda3` -> `sda`, `mmcblk0p3` -> `mmcblk0`) via sysfs.
pub(crate) fn parent_disk_of(dev: &Path) -> Option<String> {
    let canon = std::fs::canonicalize(dev).ok()?;
    let name = canon.file_name()?.to_str()?;
    let sys = Path::new("/sys/class/block").join(name);
    if !sys.join("partition").is_file() {
        return Some(name.to_string());
    }
    let part = std::fs::canonicalize(&sys).ok()?;
    part.parent()?.file_name()?.to_str().map(str::to_string)
}

/// The active slot is the partition backing `/`, so the write-target guard
/// would always reject it. Reading both slots to render the menu is safe; the
/// only rule there is that both live on the disk Luna booted from.
fn ensure_slot_on_boot_disk(dev: &Path) -> Result<(), UpdateError> {
    let Some(root) = root_mount_device() else {
        return Err(UpdateError::Other(
            "Luna can't tell which disk it runs from, so it won't read an operating-system slot."
                .into(),
        ));
    };
    match (parent_disk_of(dev), parent_disk_of(&root)) {
        (Some(target), Some(boot)) if target == boot => Ok(()),
        _ => Err(UpdateError::Other(
            "An operating-system slot is on a different disk than the one Luna runs from, so the update was not activated.".into(),
        )),
    }
}

/// Refuse to write a partition that is not on the disk backing `/` — and
/// never the very partition that backs `/` — so the update can only land
/// on the inactive slot of Luna's own boot disk.
fn ensure_on_boot_disk(dev: &Path) -> Result<(), UpdateError> {
    let Some(root) = root_mount_device() else {
        return Err(UpdateError::Other(
            "Luna can't tell which disk it runs from, so it won't write an operating-system update.".into(),
        ));
    };
    if std::fs::canonicalize(dev).ok() == Some(root.clone()) {
        return Err(UpdateError::Other(
            "The update would overwrite the partition Luna is running from, so Luna stopped. Nothing was installed.".into(),
        ));
    }
    match (parent_disk_of(dev), parent_disk_of(&root)) {
        (Some(target), Some(boot)) if target == boot => Ok(()),
        _ => Err(UpdateError::Other(
            "The update would write a different disk than the one Luna runs from, so Luna stopped. Nothing was installed.".into(),
        )),
    }
}

/// True when `dev` resolves by filesystem LABEL=LUNAASSETS is safe to
/// trust: the TOKENS magazine only ever lives on the removable install
/// stick, so a same-named filesystem on the boot disk or any fixed disk is
/// forged and must lose.
pub(crate) fn device_is_factory_media(dev: &str) -> bool {
    let Some(disk) = parent_disk_of(Path::new(dev)) else {
        return false;
    };
    let same_as_boot = root_mount_device()
        .and_then(|root| parent_disk_of(&root))
        .is_some_and(|boot| boot == disk);
    if same_as_boot {
        return false;
    }
    if std::fs::read_to_string(format!("/sys/block/{disk}/removable"))
        .map(|s| s.trim() == "1")
        .unwrap_or(false)
    {
        return true;
    }
    // USB bridges can report removable=0; the sysfs device path tells it.
    std::fs::canonicalize(format!("/sys/block/{disk}/device"))
        .map(|p| {
            p.components()
                .any(|c| crate::drives::detect::is_usb_bus_component(c.as_os_str()))
        })
        .unwrap_or(false)
}

struct PreparedTryboot {
    tmp: tempfile::NamedTempFile,
    target: PathBuf,
}

enum TrybootCommitError {
    /// The replacement never became the live environment.
    BeforeCommit(UpdateError),
    /// The replacement is live (or may be); pending intent must be retained.
    AfterCommit(UpdateError),
}

impl PreparedTryboot {
    /// Build and flush the replacement environment without changing the live
    /// boot selection. Every failure here happens before pending intent exists.
    fn prepare(esp: &Path, slot: char) -> Result<Self, UpdateError> {
        let target = esp.join("grub/grubenv");
        let parent = target
            .parent()
            .ok_or_else(|| UpdateError::Other("The boot environment has no folder.".into()))?;
        let tmp = tempfile::NamedTempFile::new_in(parent).map_err(update_io)?;
        std::fs::copy(&target, tmp.path()).map_err(update_io)?;
        let status = Command::new("grub-editenv")
            .arg(tmp.path())
            .arg("set")
            .args(tryboot_settings(slot))
            .status()
            .map_err(update_io)?;
        if !status.success() {
            return Err(UpdateError::Other(
                "Luna couldn't prepare the reboot into the new software.".into(),
            ));
        }
        std::fs::File::open(tmp.path())
            .and_then(|file| file.sync_all())
            .map_err(update_io)?;
        Ok(Self { tmp, target })
    }

    /// Expose the prepared environment. An error after the rename is uncertain,
    /// so the caller must retain pending intent rather than risk re-flashing an
    /// image that may already be selected.
    fn commit(self) -> Result<(), TrybootCommitError> {
        let Self { tmp, target } = self;
        let parent = target.parent().ok_or_else(|| {
            TrybootCommitError::BeforeCommit(UpdateError::Other(
                "The boot environment has no folder.".into(),
            ))
        })?;
        tmp.persist(&target)
            .map_err(|e| TrybootCommitError::BeforeCommit(update_io(e.error)))?;
        std::fs::File::open(parent)
            .and_then(|dir| dir.sync_all())
            .map_err(|e| TrybootCommitError::AfterCommit(update_io(e)))
    }
}

/// Repair the ESP and rewrite the startup menu for both slots before an update
/// is armed. The returned guard keeps a temporary mount alive until tryboot has
/// been committed.
///
/// Same renderer as the installer, so the menu always names the software it
/// starts: filesystem UUIDs the initramfs can resolve, the read-only root flag,
/// and an initrd line only on a slot that has one.
fn prepare_boot_menu() -> Result<EspGuard, UpdateError> {
    use crate::system::boot_menu::{self, SlotEntry};
    let slot_entry = |letter: char| -> Result<SlotEntry, UpdateError> {
        let dev = resolve_partlabel(&format!("LUNA_{letter}")).ok_or_else(|| {
            UpdateError::Other(
                "Luna couldn't find both operating-system slots, so the update was not activated."
                    .into(),
            )
        })?;
        ensure_slot_on_boot_disk(&dev)?;
        let mount = mount_slot_read_only(&dev)?;
        let boot = mount.dir.path().join("boot");
        let kernel = boot_menu::kernel_name(&boot).ok_or_else(|| {
            UpdateError::Other(
                "Luna couldn't read an operating-system kernel, so the update was not activated."
                    .into(),
            )
        })?;
        Ok(SlotEntry {
            letter,
            fs_uuid: read_ext4_uuid(&dev)?,
            kernel,
            initrd: boot_menu::initrd_name(&boot),
        })
    };
    let a = slot_entry('A')?;
    let b = slot_entry('B')?;
    let menu = boot_menu::render(&a, &b);
    let esp = find_esp_mount_or_temp()?;
    tracing::info!(esp = %esp.path.display(), tmp = esp.tmp, "wrote startup menu");
    boot_menu::write_to_esp(&esp.path, &menu)?;
    Ok(esp)
}

fn tryboot_settings(slot: char) -> [String; 3] {
    [
        format!("luna_slot={slot}"),
        "luna_boot_ok=0".into(),
        "luna_tries=3".into(),
    ]
}

struct SlotMount {
    dir: tempfile::TempDir,
}

impl Drop for SlotMount {
    fn drop(&mut self) {
        let unmount = |extra: Option<&str>| {
            let mut cmd = crate::sandbox::hardened_tool("umount");
            if let Some(extra) = extra {
                cmd.arg(extra);
            }
            run_bounded(cmd.arg(self.dir.path()), UNMOUNT_TIMEOUT)
                .map(|out| out.status.success())
                .unwrap_or(false)
        };
        if !unmount(None) && !unmount(Some("-l")) {
            tracing::warn!(path = %self.dir.path().display(), "could not unmount the OS slot");
        }
    }
}

fn mount_slot_read_only(dev: &Path) -> Result<SlotMount, UpdateError> {
    let dir = tempfile::TempDir::new().map_err(update_io)?;
    let status = run_bounded(
        crate::sandbox::hardened_tool("mount")
            .args(["-o", "ro,nosuid,nodev,noexec"])
            .arg(dev)
            .arg(dir.path()),
        MOUNT_TIMEOUT,
    );
    if !status.is_ok_and(|out| out.status.success()) {
        return Err(UpdateError::Other(
            "Luna couldn't read an operating-system slot, so the update was not activated.".into(),
        ));
    }
    Ok(SlotMount { dir })
}

struct EspGuard {
    path: PathBuf,
    tmp: bool,
}

impl Drop for EspGuard {
    fn drop(&mut self) {
        if !self.tmp {
            return;
        }
        // An update reboots the box moments after this. A boot partition left
        // mounted, or unmounted before its writes reached the card, comes back
        // with the new menu's cluster chain half-committed (FAT says the file
        // owns no clusters) and its dirty bit set; the next update then cannot
        // write the partition at all.
        unsafe { libc::sync() };
        let unmount = |extra: Option<&str>| {
            let mut cmd = crate::sandbox::hardened_tool("umount");
            if let Some(extra) = extra {
                cmd.arg(extra);
            }
            run_bounded(cmd.arg(&self.path), UNMOUNT_TIMEOUT)
                .map(|out| out.status.success())
                .unwrap_or(false)
        };
        if !unmount(None) && !unmount(Some("-l")) {
            tracing::warn!(path = %self.path.display(), "could not unmount the boot partition");
        }
        let _ = std::fs::remove_dir(&self.path);
    }
}

/// True when `point` is itself a mounted vfat filesystem on the GPT
/// partition named `partlabel` — grub-looking files on any other
/// filesystem must not arm tryboot.
fn mounted_vfat_with_partlabel(point: &Path, partlabel: &str) -> bool {
    let Ok(mounts) = std::fs::read_to_string("/proc/self/mounts") else {
        return false;
    };
    let canon = std::fs::canonicalize(point).unwrap_or_else(|_| point.to_path_buf());
    for line in mounts.lines() {
        let mut fields = line.split_whitespace();
        let (Some(dev), Some(target), Some(fs)) = (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        if !matches!(fs, "vfat" | "fat" | "msdos") {
            continue;
        }
        if Path::new(&target.replace("\\040", " ")) != canon {
            continue;
        }
        return device_has_partlabel(dev, partlabel);
    }
    false
}

fn repair_boot_partition(dev: &Path) -> Result<(), UpdateError> {
    let failed = || {
        UpdateError::Other(
            "Luna couldn't repair the boot partition, so the update was not activated.".into(),
        )
    };
    let repaired = run_bounded(
        crate::sandbox::hardened_tool("fsck.fat")
            .arg("-a")
            .arg(dev),
        MOUNT_TIMEOUT,
    )
    .map_err(|error| {
        tracing::warn!(device = %dev.display(), error = %error, "could not repair the boot partition");
        failed()
    })?;
    // fsck.fat returns 1 both when it corrected errors and when its buffered
    // writes failed. Flush, then require a read-only check to prove the FAT is
    // actually clean before the updater writes a new menu and arms tryboot.
    if !matches!(repaired.status.code(), Some(0) | Some(1)) {
        tracing::warn!(
            device = %dev.display(), code = repaired.status.code(),
            out = %String::from_utf8_lossy(&repaired.stdout).trim(),
            "could not repair the boot partition"
        );
        return Err(failed());
    }
    unsafe { libc::sync() };
    let checked = run_bounded(
        crate::sandbox::hardened_tool("fsck.fat")
            .arg("-n")
            .arg(dev),
        MOUNT_TIMEOUT,
    )
    .map_err(|error| {
        tracing::warn!(device = %dev.display(), error = %error, "could not verify the boot partition");
        failed()
    })?;
    if !checked.status.success() {
        tracing::warn!(
            device = %dev.display(), code = checked.status.code(),
            out = %String::from_utf8_lossy(&checked.stdout).trim(),
            "the boot partition is still not clean"
        );
        return Err(failed());
    }
    Ok(())
}

fn find_esp_mount_or_temp() -> Result<EspGuard, UpdateError> {
    for cand in ["/boot/efi", "/efi", "/boot"] {
        let grubenv = Path::new(cand).join("grub/grubenv");
        let grubcfg = Path::new(cand).join("grub/grub.cfg");
        if (grubenv.exists() || grubcfg.exists())
            && mounted_vfat_with_partlabel(Path::new(cand), "LUNAESP")
        {
            return Ok(EspGuard {
                path: PathBuf::from(cand),
                tmp: false,
            });
        }
    }
    // GPT partition name only — a filesystem LABEL=LUNAESP can be forged on
    // any plugged-in drive.
    let dev = resolve_partlabel("LUNAESP").ok_or_else(|| {
        UpdateError::Other("Luna couldn't find the boot partition for the update.".into())
    })?;
    ensure_on_boot_disk(&dev)?;
    // The boot partition is FAT, and FAT gives up on a chain it cannot follow:
    // a card pulled mid-update leaves it dirty, the kernel marks the whole
    // partition read-only partway through the new menu, and every later update
    // fails. Repair it before writing — the menu is rewritten from scratch.
    repair_boot_partition(&dev)?;
    let tmp = std::env::temp_dir().join(format!("luna-esp-{}", std::process::id()));
    std::fs::create_dir_all(&tmp).map_err(|e| UpdateError::Other(e.to_string()))?;
    let status = run_bounded(
        crate::sandbox::hardened_tool("mount")
            .args(["-o", "rw,nosuid,nodev,noexec"])
            .arg(&dev)
            .arg(&tmp),
        MOUNT_TIMEOUT,
    );
    if !status.is_ok_and(|out| out.status.success()) {
        let _ = std::fs::remove_dir(&tmp);
        return Err(UpdateError::Other(
            "Luna couldn't open the boot partition for the update.".into(),
        ));
    }
    Ok(EspGuard {
        path: tmp,
        tmp: true,
    })
}

/// Admin-visible update source: where Luna reads the signed update feed, which
/// channel it follows, and which Luna release keys it trusts. Empty fields mean
/// "use the built-in default" (env var if set, else the compiled-in value).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct UpdateSettings {
    /// Folder that holds `luna/<channel>.json`, with no trailing slash.
    #[serde(default)]
    pub feed_url: String,
    /// `stable` or `beta`.
    #[serde(default)]
    pub channel: String,
    /// Luna release key files (the JSON text of `keys/luna-feed.pub`). Empty
    /// means the compiled-in release key.
    #[serde(default)]
    pub keys: Vec<String>,
}

impl UpdateSettings {
    pub(crate) fn is_empty(&self) -> bool {
        self.feed_url.is_empty() && self.channel.is_empty() && self.keys.is_empty()
    }
}

/// Resolved source the updater actually uses (no empty fields left).
#[derive(Debug, Clone)]
struct ActiveSource {
    feed_url: String,
    channel: String,
    keys: Vec<String>,
}

fn active_from(feed_url: String, channel: String, keys: Vec<String>) -> ActiveSource {
    ActiveSource {
        feed_url: feed_url.trim().trim_end_matches('/').to_string(),
        channel,
        keys,
    }
}

fn first_nonempty(a: &str, b: &str) -> String {
    if a.trim().is_empty() {
        b.to_string()
    } else {
        a.trim().to_string()
    }
}

/// Defaults from env vars, falling back to the compiled-in values. Env vars
/// stay as the dev/automation override; stored settings win over them.
pub fn default_settings() -> UpdateSettings {
    UpdateSettings {
        feed_url: std::env::var("LUNA_UPDATES_FEED").unwrap_or_else(|_| DEFAULT_FEED_URL.into()),
        channel: std::env::var("LUNA_UPDATES_CHANNEL").unwrap_or_else(|_| DEFAULT_CHANNEL.into()),
        keys: vec![pinned_key()],
    }
}

/// Read the stored update source from the DB. Missing or unreadable rows
/// return `None` (the caller falls back to defaults) — a bad row must never
/// stop Luna from updating.
pub fn load_settings(conn: &Connection) -> Option<UpdateSettings> {
    let raw = crate::db::get_meta(conn, SETTINGS_META_KEY)
        .ok()
        .flatten()?;
    let settings: UpdateSettings = serde_json::from_str(&raw).ok()?;
    Some(settings)
}

/// The source Luna actually uses: every stored field with an empty value falls
/// back to the env/compiled-in default. A partially stored row (an older
/// client sent only the channel) still resolves to a complete source.
pub fn effective_settings(conn: &Connection) -> UpdateSettings {
    let stored = load_settings(conn).unwrap_or_default();
    let defaults = default_settings();
    UpdateSettings {
        feed_url: first_nonempty(&stored.feed_url, &defaults.feed_url),
        channel: first_nonempty(&stored.channel, &defaults.channel),
        keys: if stored.keys.is_empty() {
            defaults.keys
        } else {
            stored.keys
        },
    }
}

/// Persist the update source. An all-default body deletes the row so the DB
/// stays clean and future compiled-in default changes apply.
pub fn save_settings(conn: &Connection, settings: &UpdateSettings) -> anyhow::Result<()> {
    if settings.is_empty() {
        conn.execute(
            "DELETE FROM meta WHERE key = ?1",
            rusqlite::params![SETTINGS_META_KEY],
        )?;
        return Ok(());
    }
    let raw = serde_json::to_string(settings)?;
    crate::db::set_meta(conn, SETTINGS_META_KEY, &raw)
}

/// Normalize key input: each entry is the whole JSON key file, exactly as
/// `keys/luna-feed.pub` is written. Duplicate files are kept once.
fn normalize_pub_keys(entries: &[String]) -> Result<Vec<String>, &'static str> {
    let mut keys = Vec::new();
    for entry in entries {
        let text = entry.trim();
        if text.is_empty() {
            continue;
        }
        if feed::validate_public_key_file(text).is_err() {
            return Err(
                "One of those signing keys is not a valid Luna signing key. Paste the whole contents of keys/luna-feed.pub, starting with {.",
            );
        }
        if !keys.iter().any(|k: &String| k == text) {
            keys.push(text.to_string());
        }
    }
    if keys.len() > MAX_KEYS {
        return Err("That is more signing keys than Luna can keep. Remove one and try again.");
    }
    Ok(keys)
}

/// Validate an admin-supplied update source. Returns a plain-language reason
/// the save was refused, ready to show in the UI.
pub fn validate_settings(settings: &UpdateSettings) -> Result<Vec<String>, &'static str> {
    validate_settings_against(settings, None)
}

/// Validate a save, but accept a feed address that is unchanged from the one
/// Luna is already using. Re-resolving an existing public feed can fail on a
/// network whose DNS answers with a LAN address; changing only the channel
/// must not be blocked by that.
pub fn validate_settings_against(
    settings: &UpdateSettings,
    current_feed_url: Option<&str>,
) -> Result<Vec<String>, &'static str> {
    let feed_url = settings.feed_url.trim();
    if feed_url.is_empty() {
        return Err(
            "The feed address needs a value. Put in the old address if you want to keep it.",
        );
    }
    let unchanged = current_feed_url
        .map(|current| current.trim().trim_end_matches('/') == feed_url.trim_end_matches('/'))
        .unwrap_or(false);
    if !unchanged {
        crate::system::update_host::validate_feed_url_host(feed_url)?;
    }
    if !CHANNELS.contains(&settings.channel.trim()) {
        return Err("Pick Stable or Beta as the update channel.");
    }
    let total: usize = settings.keys.iter().map(|k| k.len()).sum();
    if total > MAX_PUB_TEXT_BYTES {
        return Err("That signing key list is too long. One key per line is enough.");
    }
    normalize_pub_keys(&settings.keys)
}

/// What one successful feed read tells us.
struct Resolved {
    info: UpdateInfo,
    os: Option<Part>,
    os_needed: bool,
}

/// Taking on a feed address the admin just chose. A new address is a new
/// lineage of releases, so its first feed isn't held to the old source's
/// dates or versions. That leniency covers only the first feed's own image:
/// once its date is on record the source meets every rule again.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Adopt {
    Off,
    /// Just switched to `feed_url`; no feed from it is on record yet.
    Pending {
        feed_url: String,
    },
    /// The first feed from `feed_url` is on record. Its OS image (and only
    /// that one) is still offered even when it isn't a newer version, until
    /// the source publishes something else.
    Adopted {
        feed_url: String,
        os_sha256: String,
    },
}

/// Limits on a feed's `published` date, from the box's clock.
///
/// A correctly signed feed dated far ahead (`9999-12-31T...`) would otherwise
/// become the newest date seen, and every genuine feed after it would be
/// refused as a replay: updates frozen for good. So a feed dated more than
/// [`FEED_CLOCK_SKEW_SECS`] past now is refused, and no date past that is
/// ever recorded.
///
/// The clock itself can be wrong, though (an unset RTC boots at 1970), and a
/// box must not freeze itself by refusing every genuine feed as "from the
/// future". The refusal therefore applies only when the clock reads at or
/// after [`CLOCK_FLOOR_SECS`]. On a clock before it, nothing is refused, and
/// the recorded date is capped at the floor plus the skew instead. A capped
/// record can only refuse a feed dated before that cap, and every feed
/// published once this build exists is dated after it; so the cap never
/// blocks a new genuine feed, it only means replay protection stops at the
/// floor until the clock is set. A clock that is behind but past the floor
/// refuses newer feeds until it is corrected, but records nothing for them,
/// so that too passes once the time is right.
#[derive(Debug, Clone, PartialEq, Eq)]
struct FeedDates {
    /// Latest `published` Luna accepts or records.
    ceiling: String,
    /// The clock reads at or after the floor.
    trusted: bool,
}

impl FeedDates {
    fn at(now_secs: u64) -> Self {
        let trusted = now_secs >= CLOCK_FLOOR_SECS;
        let base = if trusted { now_secs } else { CLOCK_FLOOR_SECS };
        Self {
            ceiling: utc_stamp(base.saturating_add(FEED_CLOCK_SKEW_SECS)),
            trusted,
        }
    }

    /// The feed is dated too far ahead of a clock Luna trusts.
    fn refuses(&self, published: &str) -> bool {
        self.trusted && published > self.ceiling.as_str()
    }

    /// The date to record for an accepted feed: never past the ceiling.
    fn mark(&self, published: &str) -> String {
        if published > self.ceiling.as_str() {
            self.ceiling.clone()
        } else {
            published.to_string()
        }
    }

    /// The recorded date to hold the next feed to. On a trusted clock a date
    /// past the ceiling can only have come from a future-dated feed recorded
    /// before this rule existed; it is dropped so the next genuine feed
    /// replaces it. (The no-downgrade rule still stands meanwhile.)
    fn usable_seen(&self, seen: String) -> String {
        if self.trusted && seen.as_str() > self.ceiling.as_str() {
            tracing::warn!(seen = %seen, "ignoring an update list date that is in the future");
            String::new()
        } else {
            seen
        }
    }
}

/// `YYYY-MM-DDTHH:MM:SSZ` (the feed's `published` shape) for Unix seconds.
fn utc_stamp(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

pub struct UpdateService {
    http: Box<dyn HttpGet>,
    installer: Box<dyn Installer>,
    active: Mutex<ActiveSource>,
    cache: Mutex<Option<(Instant, UpdateInfo)>>,
    /// Where Luna is in taking on a feed address the admin just chose. See
    /// [`Adopt`].
    adopt_source: Mutex<Adopt>,
    /// True from the moment an install starts until it fails or Luna restarts,
    /// so a page opened (or refreshed) mid-install still shows it.
    applying: AtomicBool,
}

impl UpdateService {
    pub fn from_env(data_dir: &Path) -> Self {
        let d = default_settings();
        Self::new(
            Box::new(UreqHttp),
            Box::new(DataDirInstaller::new(data_dir)),
            d.feed_url,
            d.channel,
        )
    }

    /// Build the service from persisted settings, falling back to env vars and
    /// compiled-in defaults for every unset field.
    pub fn from_db(conn: &Connection, data_dir: &Path) -> Self {
        let effective = effective_settings(conn);
        Self::with_keys(
            Box::new(UreqHttp),
            Box::new(DataDirInstaller::new(data_dir)),
            effective.feed_url,
            effective.channel,
            effective.keys,
        )
    }

    pub fn new(
        http: Box<dyn HttpGet>,
        installer: Box<dyn Installer>,
        feed_url: String,
        channel: String,
    ) -> Self {
        Self::with_keys(http, installer, feed_url, channel, vec![pinned_key()])
    }

    pub(crate) fn with_keys(
        http: Box<dyn HttpGet>,
        installer: Box<dyn Installer>,
        feed_url: String,
        channel: String,
        keys: Vec<String>,
    ) -> Self {
        warn_on_custom_keys(&keys);
        installer.settle_os_boot();
        Self {
            http,
            installer,
            active: Mutex::new(active_from(feed_url, channel, keys)),
            cache: Mutex::new(None),
            applying: AtomicBool::new(false),
            adopt_source: Mutex::new(Adopt::Off),
        }
    }

    /// Settle a freshly booted OS image. Called at startup, on a timer and
    /// before every feed read, because `luna-boot-ok` runs after lunad starts.
    pub fn settle_os_boot(&self) {
        self.installer.settle_os_boot();
    }

    /// True while an OS image written to the spare slot still waits for a
    /// verdict. Once none is, nothing can need settling until the next boot
    /// (an image installed now records this boot, so it waits for a restart).
    pub fn has_pending_os(&self) -> bool {
        self.installer.read_os_pending().is_some()
    }

    /// Version of the OS update that didn't start (Luna went back to the
    /// previous system), if the last one failed. The version may be empty.
    pub fn failed_os_update(&self) -> Option<String> {
        self.installer.read_os_failed()?;
        Some(self.installer.read_os_failed_version().unwrap_or_default())
    }

    /// Forget a failed OS update so the same image is offered again.
    pub fn clear_failed_os_update(&self) -> Result<(), UpdateError> {
        self.installer.clear_os_failed()?;
        *self.cache.lock().unwrap() = None;
        Ok(())
    }

    fn source(&self) -> ActiveSource {
        self.active.lock().unwrap().clone()
    }

    /// The update source currently in effect.
    pub fn settings(&self) -> UpdateSettings {
        let src = self.source();
        UpdateSettings {
            feed_url: src.feed_url,
            channel: src.channel,
            keys: src.keys,
        }
    }

    /// How many trusted keys actually parse. Zero means no feed can pass
    /// verification.
    pub fn usable_key_count(&self) -> usize {
        self.source()
            .keys
            .iter()
            .filter(|k| feed::validate_public_key_file(k).is_ok())
            .count()
    }

    /// True when the trusted keys are still the compiled-in release key.
    pub fn using_default_keys(&self) -> bool {
        is_default_keys(&self.source().keys)
    }

    /// Hot-swap the update source (admin saved new settings). Clears the
    /// cache so the next check goes to the new source.
    pub fn reconfigure(&self, feed_url: String, channel: String, keys: Vec<String>) {
        let keys = if keys.is_empty() {
            vec![pinned_key()]
        } else {
            keys
        };
        warn_on_custom_keys(&keys);
        let moved = self.active.lock().unwrap().feed_url != feed_url;
        *self.active.lock().unwrap() = active_from(feed_url, channel, keys);
        *self.cache.lock().unwrap() = None;
        if moved {
            // A different feed address is a different lineage of releases, not
            // a replay of this one. Offer what it publishes straight away.
            *self.adopt_source.lock().unwrap() = Adopt::Pending {
                feed_url: self.source().feed_url,
            };
        }
    }

    /// The last feed answer for this running version, if it is still fresh.
    /// Used when saving a preference or moving a plan while the feed is down.
    pub fn cached_info(&self, current_version: &str) -> Option<UpdateInfo> {
        let guard = self.cache.lock().ok()?;
        let (at, info) = guard.as_ref()?;
        if at.elapsed() < Duration::from_secs(3600) && info.current_version == current_version {
            Some(info.clone())
        } else {
            None
        }
    }

    pub fn check(&self, current_version: &str, force: bool) -> Result<UpdateInfo, UpdateError> {
        if !force
            && let Ok(guard) = self.cache.lock()
            && let Some((at, info)) = guard.as_ref()
            && at.elapsed() < Duration::from_secs(3600)
            && info.current_version == current_version
        {
            return Ok(info.clone());
        }
        let resolved = self.read_feed(current_version)?;
        *self.cache.lock().unwrap() = Some((Instant::now(), resolved.info.clone()));
        Ok(resolved.info)
    }

    /// Fetch, verify and read the feed for this source, then work out what
    /// (if anything) would be installed.
    fn read_feed(&self, current_version: &str) -> Result<Resolved, UpdateError> {
        self.installer.settle_os_boot();
        let src = self.source();
        let feed_path = format!("{}/{UNIT}/{}.json", src.feed_url, src.channel);
        let (status, body) = self.http.get(&feed_path)?;
        if status == 404 {
            return Err(UpdateError::NoFeed);
        }
        if status != 200 {
            // The server answered, so "couldn't reach" would be untrue: the
            // API shows its generic "couldn't check" text for `Other`.
            return Err(UpdateError::Other(format!(
                "the update server answered {status} for the feed"
            )));
        }
        // A failed download stays a download error: only an answer without
        // the file means the signature is missing.
        let (sig_status, sig) = self.http.get(&format!("{feed_path}.pq"))?;
        if sig_status != 200 {
            return Err(UpdateError::MissingSignature);
        }

        let arch = feed_arch();
        let dates = FeedDates::at(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0),
        );
        let seen = self
            .installer
            .read_feed_seen(UNIT, &src.channel)
            .unwrap_or_default();
        let seen_published = dates.usable_seen(seen.published.clone());
        let adopt_state = self.adopt_source.lock().unwrap().clone();
        // A latch left by an earlier source (a check racing `reconfigure`)
        // says nothing about this one.
        let adopt_state = match &adopt_state {
            Adopt::Pending { feed_url } | Adopt::Adopted { feed_url, .. }
                if *feed_url != src.feed_url =>
            {
                Adopt::Off
            }
            _ => adopt_state,
        };
        let pending = matches!(adopt_state, Adopt::Pending { .. });
        // The admin pointed Luna at a different feed address: don't hold its
        // first feed to the newest publish date recorded for the old one.
        // From then on that source is held to its own dates like any other.
        let newest_seen = if pending { "" } else { seen_published.as_str() };
        let newest_seq = if pending { 0 } else { seen.seq };
        let newest_digest = if pending { "" } else { seen.digest.as_str() };
        let verified = feed::check(
            &body,
            &sig,
            &src.keys,
            &feed::Request {
                unit: UNIT,
                channel: &src.channel,
                part: "os",
                os: FEED_OS,
                arch,
                installed_version: current_version,
                newest_published_seen: newest_seen,
                newest_seq_seen: newest_seq,
                newest_digest_seen: newest_digest,
            },
        )
        .map_err(map_feed_error)?;
        if dates.refuses(&verified.feed.published) {
            return Err(UpdateError::FutureDated);
        }

        let mark = dates.mark(&verified.feed.published);
        let next = FeedSeen {
            published: mark,
            seq: verified.feed.seq,
            digest: verified.digest.clone(),
        };
        let marked = if pending
            || next.published.as_str() > seen.published.as_str()
            || next.seq > seen.seq
        {
            match self.installer.write_feed_seen(UNIT, &src.channel, &next) {
                Ok(()) => true,
                Err(e) => {
                    tracing::warn!(error = %e, "couldn't remember the newest update list");
                    false
                }
            }
        } else {
            false
        };

        // Offer the new source's build even when its version isn't higher —
        // but only that one build: the exact image its first feed named. Any
        // other feed from it meets the usual no-downgrade rule, so a signed
        // older image can't ride in on the latch later.
        let adopt = match &adopt_state {
            Adopt::Off => false,
            Adopt::Pending { .. } => true,
            Adopt::Adopted { os_sha256, .. } => {
                os_sha256.eq_ignore_ascii_case(&verified.part.sha256)
            }
        };
        let next = match &adopt_state {
            // The replay rule is back on only once the new source's date is
            // on record; until then the next check (or the apply) would be
            // judged against the old source's date.
            Adopt::Pending { feed_url } if marked => Adopt::Adopted {
                feed_url: feed_url.clone(),
                os_sha256: verified.part.sha256.clone(),
            },
            Adopt::Adopted { .. } if !adopt => Adopt::Off,
            _ => adopt_state.clone(),
        };
        if next != adopt_state {
            let mut guard = self.adopt_source.lock().unwrap();
            // Don't undo a `reconfigure` that landed while this check ran.
            if *guard == adopt_state {
                *guard = next;
            }
        }

        let os = feed::select_part(&verified.feed.parts, "os", FEED_OS, arch).cloned();
        // Never move to an older release: an OS image only counts when the
        // feed is not behind what is running. A source the admin just chose is
        // taken as-is, so its image counts even when its version is lower.
        let feed_offer = verified.newer || adopt;
        let os_needed = (!verified.older || adopt)
            && match (&os, self.installer.read_os_hash()) {
                (Some(part), Some(local)) => {
                    let same =
                        |h: Option<String>| h.is_some_and(|h| h.eq_ignore_ascii_case(&part.sha256));
                    !local.eq_ignore_ascii_case(&part.sha256)
                        // Already written and waiting for its reboot, or
                        // written once and the box fell back: don't re-flash.
                        && !same(self.installer.read_os_pending())
                        && !same(self.installer.read_os_failed())
                }
                // No recorded hash: the factory install always writes one. A
                // box without it must not be surprised by a re-flash.
                _ => false,
            };
        let info = UpdateInfo {
            current_version: current_version.to_string(),
            latest_version: verified.feed.version.clone(),
            update_available: feed_offer || os_needed,
            release_notes: verified.feed.notes.clone(),
            checksum: verified.part.sha256.clone(),
            binary_name: verified.part.file.clone(),
            reboot_required: os_needed,
            feed_is_newer: verified.newer,
            from_new_source: adopt,
        };
        Ok(Resolved {
            info,
            os,
            os_needed,
        })
    }

    /// Whether an install is running right now.
    pub fn is_applying(&self) -> bool {
        self.applying.load(Ordering::SeqCst)
    }

    /// Leave the running process after an install: reboot for an OS image, or
    /// exit so the service manager starts the new binary. Runs on its own
    /// thread so the HTTP answer or scheduler can finish first.
    pub fn finish_install(reboot: bool) {
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(1));
            if reboot {
                let _ = std::process::Command::new("reboot").status();
            }
            std::process::exit(0);
        });
    }

    /// Take the single install slot. The caller must either call
    /// [`Self::apply_claimed`] or release it with [`Self::release_apply_claim`].
    pub fn claim_apply(&self) -> bool {
        self.applying
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    pub fn release_apply_claim(&self) {
        self.applying.store(false, Ordering::SeqCst);
    }

    pub fn apply(&self, current_version: &str) -> Result<UpdateInfo, UpdateError> {
        if !self.claim_apply() {
            return Err(UpdateError::Other(
                "Luna is already installing an update.".into(),
            ));
        }
        self.apply_claimed(current_version)
    }

    /// Install after [`Self::claim_apply`] succeeded. On failure the slot is
    /// released; on success it stays set because Luna restarts right after.
    pub fn apply_claimed(&self, current_version: &str) -> Result<UpdateInfo, UpdateError> {
        let result = self.apply_inner(current_version);
        if result.is_err() {
            self.release_apply_claim();
        }
        result
    }

    fn apply_inner(&self, current_version: &str) -> Result<UpdateInfo, UpdateError> {
        let resolved = self.read_feed(current_version)?;
        let mut info = resolved.info.clone();
        if !info.update_available || !resolved.os_needed {
            return Err(UpdateError::NoneAvailable);
        }

        if resolved.os_needed
            && let Some(os) = &resolved.os
        {
            let tmp = self.download_verified(os, OS_IMAGE_MAX_BYTES)?;
            if let Err(e) = self.installer.install_os_image_file(&tmp) {
                let _ = std::fs::remove_file(&tmp);
                return Err(e);
            }
            let _ = std::fs::remove_file(&tmp);
            // Not the installed hash yet: that is recorded only once the new
            // slot has booted (`Installer::settle_os_boot`).
            self.installer
                .activate_os_image(&os.sha256.to_lowercase(), &info.latest_version)?;
            info.reboot_required = true;
        } else {
            info.reboot_required = false;
        }

        *self.cache.lock().unwrap() = None;
        Ok(info)
    }

    /// Stream a feed part into the staging dir, checking size and SHA-256 as
    /// it lands (`luna_feed::download_with`). The file name is
    /// unguessable and created exclusively, so a planted symlink can't
    /// redirect the download.
    fn download_verified(&self, part: &Part, max_bytes: u64) -> Result<PathBuf, UpdateError> {
        if part.size > max_bytes {
            return Err(UpdateError::Other(
                "That update file is too large for the free memory on this Luna.".into(),
            ));
        }
        let dir = self.installer.staging_dir();
        std::fs::create_dir_all(&dir).map_err(|e| UpdateError::Other(e.to_string()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&dir)
                .map_err(|e| UpdateError::Other(e.to_string()))?
                .permissions();
            perms.set_mode(0o700);
            let _ = std::fs::set_permissions(&dir, perms);
        }
        // A cut-power install can leave an old staging file behind. It is not
        // the image being installed, so reclaim it before measuring free space.
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                if name.to_string_lossy().starts_with("luna-update-") {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
        if let Some(free) = free_space_bytes(&dir) {
            // Room for the download plus the state Luna writes while it works;
            // a failed full disk can also strand the database and logs.
            let need = part.size.saturating_add(64 * 1024 * 1024);
            if free < need {
                return Err(UpdateError::NoSpace(format!(
                    "Luna needs about {} MB free on its data disk for this update, but only {} MB is free. Remove files or add a drive, then try again.",
                    need / 1_000_000,
                    free / 1_000_000
                )));
            }
        }
        // `part.name` is what we asked the feed for ("lunad" or "os"), never
        // text the feed chose, so it is safe in a file name.
        let tmp = dir.join(format!(
            "luna-update-{}-{}",
            uuid::Uuid::new_v4().simple(),
            part.name
        ));
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| UpdateError::Other(e.to_string()))?;
        if let Err(e) = feed::download_with(part, &tmp, |url| self.http.open(url)) {
            let _ = std::fs::remove_file(&tmp);
            return Err(match e {
                FeedError::SizeMismatch | FeedError::ShaMismatch => UpdateError::Checksum,
                FeedError::AllUrlsFailed => UpdateError::Unreachable,
                other => UpdateError::Other(other.to_string()),
            });
        }
        Ok(tmp)
    }
}

/// OS the feed's `lunad` and `os` parts are published for.
const FEED_OS: &str = "linux";

fn feed_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        other => other,
    }
}

fn map_feed_error(e: FeedError) -> UpdateError {
    match e {
        FeedError::BadSignature => UpdateError::BadSignature,
        FeedError::UnknownFormat(_) => UpdateError::UnknownFormat,
        FeedError::Replayed | FeedError::BadChain => UpdateError::Replayed,
        FeedError::MissingPart => UpdateError::MissingPart,
        FeedError::WrongUnit
        | FeedError::WrongChannel
        | FeedError::Malformed(_)
        | FeedError::BadVersion(_) => UpdateError::BadFeed,
        other => UpdateError::Other(other.to_string()),
    }
}

/// Anything other than the compiled-in release key means updates come from
/// a source Luna does not control — loud in the log, flagged in System
/// check via `using_default_keys`.
fn warn_on_custom_keys(keys: &[String]) {
    if !is_default_keys(keys) {
        tracing::warn!(
            "update source is signed with custom keys, not the built-in Luna release key"
        );
    }
}

#[cfg(test)]
impl DataDirInstaller {
    fn seen_published(&self, unit: &str, channel: &str) -> Option<String> {
        Installer::read_feed_seen(self, unit, channel).map(|s| s.published)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use luna_feed::sign::TestSigner;
    use sha2::{Digest, Sha256};
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU8, Ordering};
    use std::sync::{Arc, Mutex};

    /// A fresh test key (the naming keeps the old tests readable).
    struct KeyPair {
        pk: String,
        sk: TestSigner,
    }

    impl KeyPair {
        fn generate_unencrypted_keypair() -> Result<Self, ()> {
            static NEXT: AtomicU8 = AtomicU8::new(0);
            let n = NEXT.fetch_add(1, Ordering::Relaxed);
            let label = [b"lunad-updates-".as_slice(), &[n]].concat();
            let sk = TestSigner::from_seed(&label);
            let pk = sk.public_key_file();
            Ok(Self { pk, sk })
        }
    }

    const FEED: &str = "http://feeds.test";

    struct MapHttp {
        map: HashMap<String, (u16, Vec<u8>)>,
    }

    impl HttpGet for MapHttp {
        fn get(&self, url: &str) -> Result<(u16, Vec<u8>), UpdateError> {
            self.map.get(url).cloned().ok_or(UpdateError::Unreachable)
        }
    }

    /// Records what the service installed and remembers state in memory.
    #[derive(Default)]
    struct RecInstaller {
        os: Mutex<Vec<u8>>,
        os_hash: Mutex<Option<String>>,
        os_pending: Mutex<Option<String>>,
        os_failed: Mutex<Option<String>>,
        seen: Mutex<HashMap<String, FeedSeen>>,
    }

    impl Installer for Arc<RecInstaller> {
        fn install_os_image(&self, bytes: &[u8]) -> Result<(), UpdateError> {
            *self.os.lock().unwrap() = bytes.to_vec();
            Ok(())
        }
        fn read_os_hash(&self) -> Option<String> {
            self.os_hash.lock().unwrap().clone()
        }
        fn write_os_hash(&self, hash: &str) -> Result<(), UpdateError> {
            *self.os_hash.lock().unwrap() = Some(hash.to_string());
            Ok(())
        }
        fn mark_os_pending(&self, hash: &str, _version: &str) -> Result<(), UpdateError> {
            *self.os_pending.lock().unwrap() = Some(hash.to_string());
            Ok(())
        }
        fn read_os_pending(&self) -> Option<String> {
            self.os_pending.lock().unwrap().clone()
        }
        fn read_os_failed(&self) -> Option<String> {
            self.os_failed.lock().unwrap().clone()
        }
        fn read_feed_seen(&self, unit: &str, channel: &str) -> Option<FeedSeen> {
            self.seen
                .lock()
                .unwrap()
                .get(&format!("{unit}/{channel}"))
                .cloned()
        }
        fn write_feed_seen(
            &self,
            unit: &str,
            channel: &str,
            seen: &FeedSeen,
        ) -> Result<(), UpdateError> {
            self.seen
                .lock()
                .unwrap()
                .insert(format!("{unit}/{channel}"), seen.clone());
            Ok(())
        }
    }

    impl RecInstaller {
        fn seen_published(&self, unit: &str, channel: &str) -> Option<String> {
            self.seen
                .lock()
                .unwrap()
                .get(&format!("{unit}/{channel}"))
                .map(|s| s.published.clone())
        }
    }

    fn sha(bytes: &[u8]) -> String {
        feed::hex_lower(&Sha256::digest(bytes))
    }

    fn sign(bytes: &[u8], sk: &TestSigner) -> Vec<u8> {
        sk.sign(bytes)
    }

    /// A feed with the one part a Luna release ships: the OS image, which
    /// carries the daemon and the editor packs inside it.
    #[derive(Clone)]
    struct Release<'a> {
        version: &'a str,
        published: &'a str,
        channel: &'a str,
        unit: &'a str,
        os: &'a [u8],
        seq: u64,
        prev: String,
    }

    impl Default for Release<'_> {
        fn default() -> Self {
            Release {
                version: "0.4.0",
                published: "2026-10-12T14:03:00Z",
                channel: "stable",
                unit: "luna",
                os: b"os-image-v1",
                seq: 1,
                prev: String::new(),
            }
        }
    }

    impl Release<'_> {
        fn feed_json(&self) -> String {
            let arch = feed_arch();
            let parts = [format!(
                r#"{{"name":"os","os":"linux","arch":"{arch}","file":"luna-os-x86_64.img.zst","size":{},"sha256":"{}","urls":["http://dl.test/os"]}}"#,
                self.os.len(),
                sha(self.os)
            )];
            format!(
                r#"{{"format":1,"unit":"{}","channel":"{}","version":"{}","published":"{}","seq":{},"prev":"{}","notes":"notes for {}","parts":[{}]}}"#,
                self.unit,
                self.channel,
                self.version,
                self.published,
                self.seq,
                self.prev,
                self.version,
                parts.join(",")
            )
        }

        /// The service, its trusted key, and the installer it records into.
        fn service(&self) -> (UpdateService, Arc<RecInstaller>) {
            let KeyPair { pk, sk } = KeyPair::generate_unencrypted_keypair().unwrap();
            self.service_with(&sk, pk)
        }

        fn service_with(
            &self,
            sk: &TestSigner,
            trusted: String,
        ) -> (UpdateService, Arc<RecInstaller>) {
            let body = self.feed_json().into_bytes();
            let sig = sign(&body, sk);
            let mut map = HashMap::new();
            map.insert(format!("{FEED}/luna/stable.json"), (200, body.clone()));
            map.insert(format!("{FEED}/luna/stable.json.pq"), (200, sig));
            map.insert("http://dl.test/os".into(), (200, self.os.to_vec()));
            let installer = Arc::new(RecInstaller::default());
            let svc = UpdateService::with_keys(
                Box::new(MapHttp { map }),
                Box::new(installer.clone()),
                FEED.into(),
                "stable".into(),
                vec![trusted],
            );
            (svc, installer)
        }
    }

    #[test]
    fn pinned_pub_parses() {
        assert!(
            feed::validate_public_key_file(PINNED_PUB).is_ok(),
            "keys/luna-feed.pub must contain a version 1 key"
        );
        let dir = tempfile::tempdir().unwrap();
        assert!(
            UpdateService::from_env(dir.path()).usable_key_count() > 0,
            "the pinned key must decode, or the system check flags every Luna"
        );
    }

    #[test]
    fn missing_feed_says_nothing_is_published_yet() {
        let mut map = HashMap::new();
        map.insert(format!("{FEED}/luna/stable.json"), (404, Vec::new()));
        let svc = UpdateService::with_keys(
            Box::new(MapHttp { map }),
            Box::new(Arc::new(RecInstaller::default())),
            FEED.into(),
            "stable".into(),
            vec![],
        );
        assert_eq!(svc.check("0.3.0", true).unwrap_err(), UpdateError::NoFeed);
    }

    #[test]
    fn newer_feed_is_an_update() {
        let (svc, _) = Release::default().service();
        let info = svc.check("0.3.0", true).unwrap();
        assert_eq!(info.latest_version, "0.4.0");
        assert!(info.update_available);
        assert!(!info.reboot_required);
        assert_eq!(info.release_notes, "notes for 0.4.0");
        assert_eq!(info.checksum, sha(b"os-image-v1"));
        assert_eq!(info.binary_name, "luna-os-x86_64.img.zst");
    }

    #[test]
    fn apply_never_reports_success_without_writing_an_image() {
        let (svc, inst) = Release::default().service();
        // A newer feed with no factory hash used to succeed and restart without
        // changing anything. The same happened after rollback or before reboot.
        assert_eq!(svc.apply("0.3.0").unwrap_err(), UpdateError::NoneAvailable);
        assert!(!svc.is_applying());
        *inst.os_hash.lock().unwrap() = Some("old-os-hash".into());
        *inst.os_failed.lock().unwrap() = Some(sha(b"os-image-v1"));
        assert_eq!(svc.apply("0.3.0").unwrap_err(), UpdateError::NoneAvailable);
        assert!(!svc.is_applying());
        *inst.os_failed.lock().unwrap() = None;
        *inst.os_pending.lock().unwrap() = Some(sha(b"os-image-v1"));
        assert_eq!(svc.apply("0.3.0").unwrap_err(), UpdateError::NoneAvailable);
        assert!(inst.os.lock().unwrap().is_empty());
    }

    #[test]
    fn same_or_lower_version_is_no_update_and_apply_refuses() {
        let (svc, _) = Release::default().service();
        for current in ["0.4.0", "0.5.0", "0.4.1"] {
            assert!(
                !svc.check(current, true).unwrap().update_available,
                "{current}"
            );
            assert_eq!(svc.apply(current).unwrap_err(), UpdateError::NoneAvailable);
        }
        // A beta is below its release.
        assert!(svc.check("0.4.0-beta.3", true).unwrap().update_available);
    }

    #[test]
    fn apply_installs_the_os_image() {
        let (svc, inst) = Release::default().service();
        *inst.os_hash.lock().unwrap() = Some("old-os-hash".into());
        let info = svc.apply("0.3.0").unwrap();
        // The image is the update, so applying one always asks for a reboot.
        assert!(info.reboot_required);
        assert_eq!(*inst.os.lock().unwrap(), b"os-image-v1");
    }

    #[test]
    fn apply_rejects_a_part_that_does_not_match_the_feed() {
        let r = Release::default();
        let KeyPair { pk, sk } = KeyPair::generate_unencrypted_keypair().unwrap();
        // Same feed, but the server hands out different bytes of the same size.
        let body = r.feed_json().into_bytes();
        let sig = sign(&body, &sk);
        let mut map = HashMap::new();
        map.insert(format!("{FEED}/luna/stable.json"), (200, body));
        map.insert(format!("{FEED}/luna/stable.json.pq"), (200, sig));
        map.insert("http://dl.test/os".into(), (200, b"OS-IMAGE-V1".to_vec()));
        let installer = Arc::new(RecInstaller::default());
        // A box always records the image it runs; without one Luna never
        // re-flashes (it must not be surprised by an update it cannot explain).
        *installer.os_hash.lock().unwrap() = Some("installed-image".into());
        let svc = UpdateService::with_keys(
            Box::new(MapHttp { map }),
            Box::new(installer.clone()),
            FEED.into(),
            "stable".into(),
            vec![pk],
        );
        assert_eq!(svc.apply("0.3.0").unwrap_err(), UpdateError::Checksum);
        assert!(installer.os.lock().unwrap().is_empty());
    }

    #[test]
    fn untrusted_or_missing_signature_installs_nothing() {
        let r = Release::default();
        let other = KeyPair::generate_unencrypted_keypair().unwrap().pk;
        let KeyPair { sk, .. } = KeyPair::generate_unencrypted_keypair().unwrap();
        let (svc, inst) = r.service_with(&sk, other);
        assert_eq!(svc.apply("0.3.0").unwrap_err(), UpdateError::BadSignature);
        assert!(inst.os.lock().unwrap().is_empty());

        let svc = UpdateService::with_keys(
            Box::new(MapHttp {
                map: HashMap::from([
                    (
                        format!("{FEED}/luna/stable.json"),
                        (200, r.feed_json().into_bytes()),
                    ),
                    // The server answers, but has no signature file.
                    (format!("{FEED}/luna/stable.json.pq"), (404, Vec::new())),
                ]),
            }),
            Box::new(Arc::new(RecInstaller::default())),
            FEED.into(),
            "stable".into(),
            vec!["RWnotarealkey".into()],
        );
        assert_eq!(
            svc.apply("0.3.0").unwrap_err(),
            UpdateError::MissingSignature
        );
    }

    #[test]
    fn feed_for_another_unit_or_channel_is_refused() {
        let (svc, _) = Release {
            unit: "sol",
            ..Release::default()
        }
        .service();
        assert_eq!(svc.check("0.3.0", true).unwrap_err(), UpdateError::BadFeed);
        let (svc, _) = Release {
            channel: "beta",
            ..Release::default()
        }
        .service();
        assert_eq!(svc.check("0.3.0", true).unwrap_err(), UpdateError::BadFeed);
    }

    #[test]
    fn unknown_format_is_refused_in_plain_words() {
        let r = Release::default();
        let body = r
            .feed_json()
            .replace(r#""format":1"#, r#""format":2"#)
            .into_bytes();
        let KeyPair { pk, sk } = KeyPair::generate_unencrypted_keypair().unwrap();
        let sig = sign(&body, &sk);
        let svc = UpdateService::with_keys(
            Box::new(MapHttp {
                map: HashMap::from([
                    (format!("{FEED}/luna/stable.json"), (200, body)),
                    (format!("{FEED}/luna/stable.json.pq"), (200, sig)),
                ]),
            }),
            Box::new(Arc::new(RecInstaller::default())),
            FEED.into(),
            "stable".into(),
            vec![pk],
        );
        assert_eq!(
            svc.check("0.3.0", true).unwrap_err(),
            UpdateError::UnknownFormat
        );
    }

    #[test]
    fn replayed_feed_is_refused_and_newest_published_is_remembered() {
        let (svc, inst) = Release::default().service();
        // Nothing seen yet: accepted, and the date is remembered per unit+channel.
        svc.check("0.3.0", true).unwrap();
        assert_eq!(
            inst.seen_published("luna", "stable").as_deref(),
            Some("2026-10-12T14:03:00Z")
        );
        // Equal is fine.
        svc.check("0.3.0", true).unwrap();
        // A newer one seen elsewhere makes this feed a replay.
        inst.write_feed_seen(
            "luna",
            "stable",
            &FeedSeen {
                published: "2026-10-13T00:00:00Z".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(svc.check("0.3.0", true).unwrap_err(), UpdateError::Replayed);
        // The date never moves backwards.
        assert_eq!(
            inst.seen_published("luna", "stable").as_deref(),
            Some("2026-10-13T00:00:00Z")
        );
        // Another channel's state is separate.
        assert_eq!(inst.seen_published("luna", "beta"), None);
    }

    #[test]
    fn os_part_with_a_different_hash_is_applied_and_hash_stored() {
        let r = Release {
            os: b"os-image-v2",
            ..Release::default()
        };
        let (svc, inst) = r.service();
        *inst.os_hash.lock().unwrap() = Some("old-os-hash".into());
        // A different image than the one installed: an update that reboots.
        let info = svc.check("0.4.0", true).unwrap();
        assert!(info.update_available);
        assert!(info.reboot_required);
        let applied = svc.apply("0.4.0").unwrap();
        assert!(applied.reboot_required);
        assert_eq!(*inst.os.lock().unwrap(), b"os-image-v2");
        // Not recorded as installed until the new slot has booted.
        assert_eq!(*inst.os_hash.lock().unwrap(), Some("old-os-hash".into()));
        assert_eq!(*inst.os_pending.lock().unwrap(), Some(sha(b"os-image-v2")));
        // Written and waiting for its reboot: the next look finds nothing to do.
        assert!(!svc.check("0.4.0", true).unwrap().update_available);
    }

    #[test]
    fn an_image_that_already_failed_to_boot_is_not_offered_again() {
        let r = Release {
            os: b"os-image-v2",
            ..Release::default()
        };
        let (svc, inst) = r.service();
        *inst.os_hash.lock().unwrap() = Some("old-os-hash".into());
        *inst.os_failed.lock().unwrap() = Some(sha(b"os-image-v2").to_uppercase());
        assert!(!svc.check("0.4.0", true).unwrap().update_available);
        // A different image is still offered.
        *inst.os_failed.lock().unwrap() = Some("some-other-image".into());
        assert!(svc.check("0.4.0", true).unwrap().update_available);
    }

    #[derive(Default)]
    struct FakeSlot {
        log: Mutex<Vec<String>>,
        fail_at: Option<&'static str>,
    }

    impl FakeSlot {
        fn step(&self, what: &str) -> Result<(), UpdateError> {
            self.log.lock().unwrap().push(what.to_string());
            if self.fail_at == Some(what) {
                Err(UpdateError::Other(format!("{what} failed")))
            } else {
                Ok(())
            }
        }
        fn log(&self) -> Vec<String> {
            self.log.lock().unwrap().clone()
        }
    }

    impl SlotOps for FakeSlot {
        fn read_uuid(&self, _part: &Path) -> Result<String, UpdateError> {
            self.step("read_uuid")?;
            Ok("11111111-2222-3333-4444-555555555555".into())
        }
        fn check_fs(&self, _part: &Path) -> Result<(), UpdateError> {
            self.step("fsck")
        }
        fn set_uuid(&self, _part: &Path, uuid: &str) -> Result<(), UpdateError> {
            self.step(&format!("uuid {uuid}"))
        }
        fn set_label(&self, _part: &Path, label: &str) {
            let _ = self.step(&format!("label {label}"));
        }
        fn sync_slot(&self, _part: &Path) -> Result<(), UpdateError> {
            self.step("sync")
        }
    }

    #[test]
    fn slot_is_written_checked_given_its_old_uuid_then_flushed() {
        let ops = FakeSlot::default();
        prepare_os_slot(&ops, Path::new("/dev/x"), 'B', || ops.step("write")).unwrap();
        assert_eq!(
            ops.log(),
            [
                "read_uuid",
                "write",
                "fsck",
                "uuid 11111111-2222-3333-4444-555555555555",
                "label LUNA_B",
                "sync"
            ]
        );
    }

    #[test]
    fn slot_preparation_stops_when_a_step_fails() {
        for bad in [
            "read_uuid",
            "write",
            "fsck",
            "uuid 11111111-2222-3333-4444-555555555555",
            "sync",
        ] {
            let ops = FakeSlot {
                fail_at: Some(bad),
                ..FakeSlot::default()
            };
            assert!(prepare_os_slot(&ops, Path::new("/dev/x"), 'A', || ops.step("write")).is_err());
            assert_eq!(ops.log().last().map(String::as_str), Some(bad));
        }
        // Nothing is written when the old UUID can't be read.
        let ops = FakeSlot {
            fail_at: Some("read_uuid"),
            ..FakeSlot::default()
        };
        let _ = prepare_os_slot(&ops, Path::new("/dev/x"), 'A', || ops.step("write"));
        assert_eq!(ops.log(), ["read_uuid"]);
    }

    #[test]
    fn interrupted_activation_preserves_boot_settings_and_pending_intent() {
        for fail_at in [Some("pending"), Some("boot preparation"), None] {
            let dir = tempfile::tempdir().unwrap();
            let installer = DataDirInstaller::new(dir.path());
            installer.write_os_hash("old-hash").unwrap();
            let pending = dir.path().join(OS_PENDING_FILE);
            let env = dir.path().join("grubenv");
            let old = "luna_slot=A\nluna_boot_ok=1\nluna_tries=3\n";
            std::fs::write(&env, old).unwrap();
            let result = activate_prepared_image(
                || {
                    if fail_at == Some("pending") {
                        return Err(UpdateError::Other("pending failed".into()));
                    }
                    write_atomic(&pending, "new-hash B boot-before 0.5.0\n")
                },
                || {
                    // Activation must find a complete pending record before
                    // attempting to change any boot settings.
                    assert_eq!(read_pending(dir.path()).unwrap().hash, "new-hash");
                    replace_durable(&env, |tmp| {
                        std::fs::write(tmp, tryboot_settings('B').join("\n")).map_err(update_io)?;
                        // Interrupt after preparing the replacement, before
                        // exposing it as the live boot environment.
                        assert_eq!(std::fs::read_to_string(&env).unwrap(), old);
                        if fail_at == Some("boot preparation") {
                            return Err(UpdateError::Other("boot preparation failed".into()));
                        }
                        Ok(())
                    })
                },
            );
            assert_eq!(result.is_err(), fail_at.is_some());
            assert_eq!(pending.exists(), fail_at != Some("pending"));
            assert_eq!(installer.read_os_hash().as_deref(), Some("old-hash"));
            if fail_at.is_some() {
                assert_eq!(std::fs::read_to_string(&env).unwrap(), old);
            } else {
                assert_eq!(
                    std::fs::read_to_string(&env).unwrap(),
                    "luna_slot=B\nluna_boot_ok=0\nluna_tries=3"
                );
                assert_eq!(
                    installer.settle_pending(Some('B'), "boot-after", false),
                    Settle::Unconfirmed
                );
                assert_eq!(installer.read_os_hash().as_deref(), Some("old-hash"));
                assert_eq!(
                    installer.settle_pending(Some('B'), "boot-after", true),
                    Settle::Booted
                );
                assert_eq!(installer.read_os_hash().as_deref(), Some("new-hash"));
            }
        }
    }

    #[test]
    fn uncertain_boot_commit_keeps_the_pending_record() {
        let dir = tempfile::tempdir().unwrap();
        let pending = dir.path().join(OS_PENDING_FILE);
        let env = dir.path().join("grubenv");
        let result = activate_prepared_image(
            || write_atomic(&pending, "new-hash B boot-before 0.5.0\n"),
            || {
                write_atomic(&env, &tryboot_settings('B').join("\n"))?;
                // The rename may have happened even when a later directory
                // flush or unmount reports an error. Do not erase its intent.
                Err(UpdateError::Other("boot commit uncertain".into()))
            },
        );
        assert!(result.is_err());
        assert_eq!(read_pending(dir.path()).unwrap().hash, "new-hash");
        assert_eq!(
            std::fs::read_to_string(env).unwrap(),
            tryboot_settings('B').join("\n")
        );
    }

    #[test]
    fn interruption_before_boot_commit_keeps_the_old_system_recoverable() {
        let dir = tempfile::tempdir().unwrap();
        let installer = DataDirInstaller::new(dir.path());
        installer.write_os_hash("old-hash").unwrap();
        write_atomic(
            &dir.path().join(OS_PENDING_FILE),
            "new-hash B boot-before 0.5.0\n",
        )
        .unwrap();
        // Pending intent survived, but boot selection did not change. This
        // becomes a failed update that can be retried from the existing UI.
        assert_eq!(
            installer.settle_pending(Some('A'), "boot-after", true),
            Settle::FellBack
        );
        assert_eq!(installer.read_os_hash().as_deref(), Some("old-hash"));
        assert_eq!(installer.read_os_failed().as_deref(), Some("new-hash"));
        assert!(installer.read_os_pending().is_none());
        installer.clear_os_failed().unwrap();
        assert!(installer.read_os_failed().is_none());
    }

    #[test]
    fn the_slot_id_comes_from_the_boot_menu_not_from_a_half_written_slot() {
        let cfg = r#"menuentry "Luna" {
    if [ "$luna_slot" = "B" ]; then
      search --no-floppy --fs-uuid --set=root bbbbbbbb-2222-3333-4444-555555555555
      linux /boot/vmlinuz-lts root=PARTLABEL=LUNA_B luna.fsuuid=bbbbbbbb-2222-3333-4444-555555555555 luna.slot=B quiet
    else
      search --no-floppy --fs-uuid --set=root aaaaaaaa-2222-3333-4444-555555555555
      linux /boot/vmlinuz-lts root=PARTLABEL=LUNA_A luna.fsuuid=aaaaaaaa-2222-3333-4444-555555555555 luna.slot=A quiet
    fi
}"#;
        assert_eq!(
            pinned_uuid_from_grub_cfg(cfg, 'B').as_deref(),
            Some("bbbbbbbb-2222-3333-4444-555555555555")
        );
        assert_eq!(
            pinned_uuid_from_grub_cfg(cfg, 'A').as_deref(),
            Some("aaaaaaaa-2222-3333-4444-555555555555")
        );
        assert_eq!(pinned_uuid_from_grub_cfg("nothing here", 'A'), None);
        // A menu from before partition labels: the ID rode in root=UUID=.
        let old = "      linux /boot/vmlinuz-lts root=UUID=cccccccc-2222-3333-4444-555555555555 luna.slot=A quiet";
        assert_eq!(
            pinned_uuid_from_grub_cfg(old, 'A').as_deref(),
            Some("cccccccc-2222-3333-4444-555555555555")
        );
    }

    #[test]
    fn fsck_exit_codes_zero_and_one_are_success() {
        assert!(fsck_succeeded(Some(0)));
        assert!(fsck_succeeded(Some(1)));
        assert!(!fsck_succeeded(Some(2)));
        assert!(!fsck_succeeded(Some(4)));
        assert!(!fsck_succeeded(None));
    }

    #[test]
    fn ext4_uuid_is_read_from_the_superblock() {
        let dir = tempfile::tempdir().unwrap();
        let dev = dir.path().join("slot");
        let mut img = vec![0u8; 4096];
        img[1024 + 0x38] = 0x53;
        img[1024 + 0x39] = 0xEF;
        let raw: [u8; 16] = [
            0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x01, 0x23, 0x45, 0x67, 0x89, 0xab,
            0xcd, 0xef,
        ];
        img[1024 + 0x68..1024 + 0x78].copy_from_slice(&raw);
        std::fs::write(&dev, &img).unwrap();
        assert_eq!(
            read_ext4_uuid(&dev).unwrap(),
            "01234567-89ab-cdef-0123-456789abcdef"
        );
        // Not ext4 (no magic): refused, never guessed.
        img[1024 + 0x38] = 0;
        std::fs::write(&dev, &img).unwrap();
        assert!(read_ext4_uuid(&dev).is_err());
        assert!(read_ext4_uuid(&dir.path().join("missing")).is_err());
    }

    fn pending_installer(dir: &Path) -> DataDirInstaller {
        let inst = DataDirInstaller::new(dir);
        inst.write_os_hash("old").unwrap();
        std::fs::write(dir.join(OS_PENDING_FILE), "newhash B boot-1\n").unwrap();
        inst
    }

    #[test]
    fn pending_hash_is_recorded_only_after_the_new_slot_boots() {
        let dir = tempfile::tempdir().unwrap();
        let inst = pending_installer(dir.path());
        // Same boot (e.g. lunad restarted before the reboot): no verdict.
        assert_eq!(
            inst.settle_pending(Some('A'), "boot-1", true),
            Settle::SameBoot
        );
        assert_eq!(inst.read_os_hash().as_deref(), Some("old"));
        assert_eq!(inst.read_os_pending().as_deref(), Some("newhash"));
        // Unknown slot after a reboot: leave it for a boot that can tell.
        assert_eq!(inst.settle_pending(None, "boot-2", true), Settle::Nothing);
        assert_eq!(inst.read_os_pending().as_deref(), Some("newhash"));
        // Rebooted into the new slot, but boot-ok hasn't confirmed it: wait.
        assert_eq!(
            inst.settle_pending(Some('B'), "boot-2", false),
            Settle::Unconfirmed
        );
        assert_eq!(inst.read_os_hash().as_deref(), Some("old"));
        assert_eq!(inst.read_os_pending().as_deref(), Some("newhash"));
        // boot-ok confirmed it: now it counts.
        assert_eq!(
            inst.settle_pending(Some('B'), "boot-2", true),
            Settle::Booted
        );
        assert_eq!(inst.read_os_hash().as_deref(), Some("newhash"));
        assert_eq!(inst.read_os_pending(), None);
        assert_eq!(inst.read_os_failed(), None);
        assert_eq!(
            inst.settle_pending(Some('B'), "boot-3", true),
            Settle::Nothing
        );
    }

    #[test]
    fn fallback_keeps_the_old_hash_and_remembers_the_failed_image() {
        let dir = tempfile::tempdir().unwrap();
        let inst = pending_installer(dir.path());
        // Rebooted, but on the old slot: GRUB fell back.
        assert_eq!(
            inst.settle_pending(Some('A'), "boot-2", false),
            Settle::FellBack
        );
        assert_eq!(inst.read_os_hash().as_deref(), Some("old"));
        assert_eq!(inst.read_os_pending(), None);
        assert_eq!(inst.read_os_failed().as_deref(), Some("newhash"));
        // A later image that boots clears the failure.
        std::fs::write(dir.path().join(OS_PENDING_FILE), "better A boot-2 1.2.3\n").unwrap();
        assert_eq!(
            inst.settle_pending(Some('A'), "boot-3", true),
            Settle::Booted
        );
        assert_eq!(inst.read_os_failed(), None);
    }

    #[test]
    fn fallback_remembers_the_failed_version_and_it_can_be_cleared() {
        let dir = tempfile::tempdir().unwrap();
        let inst = DataDirInstaller::new(dir.path());
        inst.write_os_hash("old").unwrap();
        std::fs::write(dir.path().join(OS_PENDING_FILE), "newhash B boot-1 0.9.0\n").unwrap();
        // Fallback needs no boot-ok: the old slot is simply what came up.
        assert_eq!(
            inst.settle_pending(Some('A'), "boot-2", false),
            Settle::FellBack
        );
        assert_eq!(inst.read_os_failed().as_deref(), Some("newhash"));
        assert_eq!(inst.read_os_failed_version().as_deref(), Some("0.9.0"));
        inst.clear_os_failed().unwrap();
        assert_eq!(inst.read_os_failed(), None);
        // Clearing when nothing failed is fine.
        inst.clear_os_failed().unwrap();
    }

    #[test]
    fn boot_ok_counts_only_for_this_boot() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("boot-ok");
        assert!(!boot_ok_confirmed(&marker, "boot-2"));
        std::fs::write(&marker, "boot-1\n").unwrap();
        assert!(!boot_ok_confirmed(&marker, "boot-2"));
        std::fs::write(&marker, "boot-2\n").unwrap();
        assert!(boot_ok_confirmed(&marker, "boot-2"));
        assert!(!boot_ok_confirmed(&marker, ""));
    }

    #[test]
    fn os_part_is_skipped_when_hash_matches_unknown_or_feed_is_older() {
        let r = Release {
            os: b"os-image-v2",
            ..Release::default()
        };
        let (svc, inst) = r.service();
        // Matching hash.
        *inst.os_hash.lock().unwrap() = Some(sha(b"os-image-v2"));
        assert!(!svc.check("0.4.0", true).unwrap().update_available);
        // No recorded hash: never surprise a box with a re-flash.
        *inst.os_hash.lock().unwrap() = None;
        assert!(!svc.check("0.4.0", true).unwrap().update_available);
        // Feed older than what is running: never go backwards, OS included.
        *inst.os_hash.lock().unwrap() = Some("different".into());
        assert!(!svc.check("0.5.0", true).unwrap().update_available);
    }

    #[test]
    fn slot_image_is_decompressed_as_a_stream() {
        let dir = tempfile::tempdir().unwrap();
        let image: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();

        // New zstd image.
        let zst = dir.path().join("os.img.zst");
        std::fs::write(&zst, zstd::encode_all(&image[..], 3).unwrap()).unwrap();
        let out = dir.path().join("slot");
        decompress_image_streaming(&zst, &out, 1 << 20).unwrap();
        assert_eq!(std::fs::read(&out).unwrap(), image);

        // Old xz images still install.
        let xz = dir.path().join("os.img.xz");
        {
            let mut w = lzma_rust2::XzWriter::new(
                std::fs::File::create(&xz).unwrap(),
                lzma_rust2::XzOptions::with_preset(1),
            )
            .unwrap();
            w.write_all(&image).unwrap();
            w.finish().unwrap();
        }
        let out_xz = dir.path().join("slot-xz");
        decompress_image_streaming(&xz, &out_xz, 1 << 20).unwrap();
        assert_eq!(std::fs::read(&out_xz).unwrap(), image);

        // Over the cap: refused rather than written past the slot.
        let capped = dir.path().join("capped");
        let err = decompress_image_streaming(&zst, &capped, 1000).unwrap_err();
        assert!(matches!(err, UpdateError::Other(m) if m.contains("larger")));

        // Not a supported image at all.
        let junk = dir.path().join("junk.bin");
        std::fs::write(&junk, b"definitely not an image").unwrap();
        assert!(decompress_image_streaming(&junk, &dir.path().join("o2"), 1 << 20).is_err());
    }

    #[test]
    fn data_dir_installer_remembers_hash_and_feed_dates() {
        let dir = tempfile::tempdir().unwrap();
        let inst = DataDirInstaller::new(dir.path());
        inst.write_os_hash("abc123").unwrap();
        assert_eq!(inst.read_os_hash().as_deref(), Some("abc123"));

        assert_eq!(inst.seen_published("luna", "stable"), None);
        inst.write_feed_seen(
            "luna",
            "stable",
            &FeedSeen {
                published: "2026-10-12T14:03:00Z".into(),
                ..Default::default()
            },
        )
        .unwrap();
        inst.write_feed_seen(
            "luna",
            "beta",
            &FeedSeen {
                published: "2026-10-14T00:00:00Z".into(),
                ..Default::default()
            },
        )
        .unwrap();
        let again = DataDirInstaller::new(dir.path());
        assert_eq!(
            again.seen_published("luna", "stable").as_deref(),
            Some("2026-10-12T14:03:00Z")
        );
        assert_eq!(
            again.seen_published("luna", "beta").as_deref(),
            Some("2026-10-14T00:00:00Z")
        );
    }

    #[test]
    fn settings_round_trip_through_db() {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        assert!(load_settings(&conn).is_none());
        let settings = UpdateSettings {
            feed_url: "https://staging.feeds.test/feeds".into(),
            channel: "beta".into(),
            keys: vec!["RWnotarealkey".into()],
        };
        save_settings(&conn, &settings).unwrap();
        assert_eq!(load_settings(&conn).unwrap(), settings);
        save_settings(&conn, &UpdateSettings::default()).unwrap();
        assert!(load_settings(&conn).is_none());
    }

    #[test]
    fn settings_survive_bad_row() {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::set_meta(&conn, SETTINGS_META_KEY, "{not json").unwrap();
        // A corrupt row must never stop the updater — fall back to defaults.
        assert!(load_settings(&conn).is_none());
    }

    #[test]
    fn from_db_uses_stored_source_and_falls_back_to_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let key = KeyPair::generate_unencrypted_keypair().unwrap().pk;
        save_settings(
            &conn,
            &UpdateSettings {
                feed_url: "https://staging.feeds.test/feeds/".into(),
                channel: "beta".into(),
                keys: vec![key.clone()],
            },
        )
        .unwrap();
        let svc = UpdateService::from_db(&conn, dir.path());
        let got = svc.settings();
        assert_eq!(got.feed_url, "https://staging.feeds.test/feeds");
        assert_eq!(got.channel, "beta");
        assert_eq!(got.keys, vec![key]);
        assert!(!svc.using_default_keys());

        let conn2 = crate::db::open(&dir.path().join("luna2.db")).unwrap();
        let svc2 = UpdateService::from_db(&conn2, dir.path());
        let got2 = svc2.settings();
        assert_eq!(got2.feed_url, DEFAULT_FEED_URL);
        assert_eq!(got2.channel, "stable");
        assert!(svc2.using_default_keys());
    }

    #[test]
    fn validate_settings_rejects_bad_input() {
        let base = UpdateSettings {
            feed_url: "https://feeds.test/feeds".into(),
            channel: "stable".into(),
            keys: vec![],
        };
        assert!(validate_settings(&base).is_ok());
        let beta = UpdateSettings {
            channel: "beta".into(),
            ..base.clone()
        };
        assert!(validate_settings(&beta).is_ok());
        let nightly = UpdateSettings {
            channel: "nightly".into(),
            ..base.clone()
        };
        assert!(validate_settings(&nightly).is_err());
        let empty_channel = UpdateSettings {
            channel: "".into(),
            ..base.clone()
        };
        assert!(validate_settings(&empty_channel).is_err());
        let empty = UpdateSettings {
            feed_url: "".into(),
            ..base.clone()
        };
        assert!(validate_settings(&empty).is_err());
        let no_scheme = UpdateSettings {
            feed_url: "ftp://feeds.test".into(),
            ..base.clone()
        };
        assert!(validate_settings(&no_scheme).is_err());
        let bad_key = UpdateSettings {
            keys: vec!["not-a-key".into()],
            ..base.clone()
        };
        assert!(validate_settings(&bad_key).is_err());
        let private_host = UpdateSettings {
            feed_url: "https://192.168.1.10/feeds".into(),
            ..base.clone()
        };
        assert!(validate_settings(&private_host).is_err());
        // Plain http is allowed for a source on this machine/network only.
        for ok in ["http://127.0.0.1:3000/feeds", "http://192.168.1.10/feeds"] {
            let s = UpdateSettings {
                feed_url: ok.into(),
                ..base.clone()
            };
            assert!(validate_settings(&s).is_ok(), "{ok}");
        }
        let public_http = UpdateSettings {
            feed_url: "http://203.0.113.10/feeds".into(),
            ..base.clone()
        };
        assert!(validate_settings(&public_http).is_err());
        // A whole key file is accepted as-is (outer whitespace trimmed).
        let real = KeyPair::generate_unencrypted_keypair().unwrap().pk;
        let file = UpdateSettings {
            keys: vec![format!("  {real}\n")],
            ..base
        };
        assert_eq!(validate_settings(&file).unwrap(), vec![real]);
    }

    #[test]
    fn unchanged_feed_is_not_revalidated() {
        // A LAN feed is refused when it is new, but saving the channel must
        // not re-resolve a feed Luna is already using (split-horizon DNS maps
        // a public name to a LAN address on some networks).
        let settings = UpdateSettings {
            feed_url: "https://192.168.1.10/feeds/".into(),
            channel: "beta".into(),
            keys: vec![],
        };
        assert!(validate_settings_against(&settings, Some("https://192.168.1.10/feeds")).is_ok());
        assert!(validate_settings_against(&settings, Some("https://192.168.1.11/feeds")).is_err());
        assert!(validate_settings_against(&settings, None).is_err());
    }

    #[test]
    fn custom_source_with_custom_key_installs() {
        // The acceptance case for pointing Luna at a staging feed.
        let (svc, inst) = Release::default().service();
        assert!(!svc.using_default_keys());
        *inst.os_hash.lock().unwrap() = Some("installed-image".into());
        svc.apply("0.1.0").unwrap();
        assert_eq!(*inst.os.lock().unwrap(), b"os-image-v1");
    }

    #[test]
    fn reconfigure_swaps_source_and_clears_cache() {
        let r = Release::default();
        let KeyPair { pk, sk } = KeyPair::generate_unencrypted_keypair().unwrap();
        let body = r.feed_json().into_bytes();
        let sig = sign(&body, &sk);
        let beta_body = Release {
            channel: "beta",
            version: "0.5.0-beta.1",
            ..Release::default()
        }
        .feed_json()
        .into_bytes();
        let beta_sig = sign(&beta_body, &sk);
        let mut map = HashMap::new();
        map.insert(format!("{FEED}/luna/stable.json"), (200, body));
        map.insert(format!("{FEED}/luna/stable.json.pq"), (200, sig));
        map.insert("http://other.test/luna/beta.json".into(), (200, beta_body));
        map.insert(
            "http://other.test/luna/beta.json.pq".into(),
            (200, beta_sig),
        );
        let svc = UpdateService::with_keys(
            Box::new(MapHttp { map }),
            Box::new(Arc::new(RecInstaller::default())),
            FEED.into(),
            "stable".into(),
            vec![pk.clone()],
        );
        assert_eq!(svc.check("0.3.0", false).unwrap().latest_version, "0.4.0");
        // The hour-long cache holds that result.
        assert_eq!(svc.check("0.3.0", false).unwrap().latest_version, "0.4.0");
        svc.reconfigure("http://other.test".into(), "beta".into(), vec![pk]);
        assert_eq!(
            svc.check("0.3.0", false).unwrap().latest_version,
            "0.5.0-beta.1"
        );
    }

    /// Serves whatever the test puts in it, so a feed can change mid-test.
    type Responses = HashMap<String, (u16, Vec<u8>)>;

    #[derive(Clone, Default)]
    struct SharedHttp(
        Arc<Mutex<Responses>>,
        Arc<Mutex<HashMap<String, (u64, String)>>>,
    );

    impl HttpGet for SharedHttp {
        fn get(&self, url: &str) -> Result<(u16, Vec<u8>), UpdateError> {
            self.0
                .lock()
                .unwrap()
                .get(url)
                .cloned()
                .ok_or(UpdateError::Unreachable)
        }
    }

    impl SharedHttp {
        /// Publish `r` as `<base>/luna/stable.json`, signed with `sk`. Feeds on
        /// one base form a chain: seq increments and prev is the last digest.
        fn publish(&self, base: &str, r: &Release<'_>, sk: &TestSigner) {
            let mut last = self.1.lock().unwrap();
            let (seq, prev) = match last.get(base) {
                Some((seq, digest)) => (seq + 1, digest.clone()),
                None => (1, String::new()),
            };
            let mut r = r.clone();
            r.seq = seq;
            r.prev = prev;
            let body = r.feed_json().into_bytes();
            let digest = sha(&body);
            let sig = sign(&body, sk);
            let mut map = self.0.lock().unwrap();
            map.insert(format!("{base}/luna/stable.json"), (200, body));
            map.insert(format!("{base}/luna/stable.json.pq"), (200, sig));
            last.insert(base.to_string(), (seq, digest));
            map.insert("http://dl.test/os".into(), (200, r.os.to_vec()));
        }
    }

    #[test]
    fn utc_stamps_match_the_feed_format() {
        assert_eq!(utc_stamp(0), "1970-01-01T00:00:00Z");
        assert_eq!(utc_stamp(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(utc_stamp(1_795_000_000), "2026-11-18T11:06:40Z");
        assert_eq!(utc_stamp(CLOCK_FLOOR_SECS), "2026-11-01T00:00:00Z");
    }

    #[test]
    fn feed_dates_on_a_trusted_clock_refuse_the_far_future() {
        // 2026-11-18T11:06:40Z
        let d = FeedDates::at(1_795_000_000);
        assert!(d.trusted);
        assert_eq!(d.ceiling, "2026-11-19T11:06:40Z");
        assert!(d.refuses("9999-12-31T23:59:59Z"));
        assert!(d.refuses("2026-11-19T11:06:41Z"));
        // A slow clock: a feed a few hours ahead is still fine.
        assert!(!d.refuses("2026-11-18T20:00:00Z"));
        assert_eq!(d.mark("2026-11-18T20:00:00Z"), "2026-11-18T20:00:00Z");
        // A future date already on record is dropped, a real one kept.
        assert_eq!(d.usable_seen("9999-12-31T23:59:59Z".into()), "");
        assert_eq!(
            d.usable_seen("2026-11-10T00:00:00Z".into()),
            "2026-11-10T00:00:00Z"
        );
    }

    #[test]
    fn feed_dates_on_a_wrong_clock_never_freeze_updates() {
        // An unset RTC: 1970. Nothing is refused for being "in the future"...
        let d = FeedDates::at(0);
        assert!(!d.trusted);
        assert!(!d.refuses("2027-03-01T00:00:00Z"));
        assert!(!d.refuses("9999-12-31T23:59:59Z"));
        // ...but nothing past the floor plus a day is ever recorded, so a
        // genuine feed after the floor always passes the replay rule.
        assert_eq!(d.mark("9999-12-31T23:59:59Z"), "2026-11-02T00:00:00Z");
        assert_eq!(d.mark("2026-10-12T14:03:00Z"), "2026-10-12T14:03:00Z");
        assert!("2026-11-05T00:00:00Z" >= d.mark("9999-12-31T23:59:59Z").as_str());
        // A real date on record is kept: the clock, not the record, is wrong.
        assert_eq!(
            d.usable_seen("2027-01-01T00:00:00Z".into()),
            "2027-01-01T00:00:00Z"
        );
    }

    #[test]
    fn a_feed_dated_in_the_future_is_refused_and_not_remembered() {
        let r = Release {
            published: "9999-12-31T23:59:59Z",
            ..Release::default()
        };
        let (svc, inst) = r.service();
        assert_eq!(
            svc.check("0.3.0", true).unwrap_err(),
            UpdateError::FutureDated
        );
        assert_eq!(inst.seen_published("luna", "stable"), None);
    }

    #[test]
    fn a_future_date_already_on_record_does_not_block_genuine_feeds() {
        // Recorded before the date limit existed.
        let (svc, inst) = Release::default().service();
        inst.write_feed_seen(
            "luna",
            "stable",
            &FeedSeen {
                published: "9999-12-31T23:59:59Z".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(svc.check("0.3.0", true).unwrap().update_available);
        assert_eq!(
            inst.seen_published("luna", "stable").as_deref(),
            Some("2026-10-12T14:03:00Z")
        );
    }

    #[test]
    fn a_new_source_is_taken_as_is_once_then_held_to_the_rules() {
        let KeyPair { pk, sk } = KeyPair::generate_unencrypted_keypair().unwrap();
        let http = SharedHttp::default();
        http.publish(FEED, &Release::default(), &sk);
        const OTHER: &str = "http://other.test";
        let older_build = Release {
            version: "0.2.0",
            published: "2026-09-01T00:00:00Z",
            os: b"os-image-new-source",
            ..Release::default()
        };
        http.publish(OTHER, &older_build, &sk);
        let installer = Arc::new(RecInstaller::default());
        *installer.os_hash.lock().unwrap() = Some("installed-image".into());
        let svc = UpdateService::with_keys(
            Box::new(http.clone()),
            Box::new(installer.clone()),
            FEED.into(),
            "stable".into(),
            vec![pk.clone()],
        );
        svc.check("0.3.0", true).unwrap();
        assert_eq!(
            installer.seen_published("luna", "stable").as_deref(),
            Some("2026-10-12T14:03:00Z")
        );

        // The admin picks another source. Its build is offered even though it
        // is older, and its own date replaces the old source's.
        svc.reconfigure(OTHER.into(), "stable".into(), vec![pk]);
        let first = svc.check("0.3.0", true).unwrap();
        assert!(first.update_available && first.from_new_source);
        assert_eq!(
            installer.seen_published("luna", "stable").as_deref(),
            Some("2026-09-01T00:00:00Z")
        );
        // Checking again (as the page does) and installing still work.
        assert!(svc.check("0.3.0", true).unwrap().from_new_source);
        svc.apply("0.3.0").unwrap();
        assert_eq!(*installer.os.lock().unwrap(), b"os-image-new-source");

        // An older signed feed from the new source is now a replay.
        http.publish(
            OTHER,
            &Release {
                version: "0.1.0",
                published: "2026-08-01T00:00:00Z",
                os: b"os-image-replayed",
                ..Release::default()
            },
            &sk,
        );
        assert_eq!(svc.check("0.3.0", true).unwrap_err(), UpdateError::Replayed);

        // A fresh feed with a different, lower build is not offered: the
        // no-downgrade rule is back on.
        http.publish(
            OTHER,
            &Release {
                version: "0.1.5",
                published: "2026-10-01T00:00:00Z",
                os: b"os-image-downgrade",
                ..Release::default()
            },
            &sk,
        );
        let later = svc.check("0.3.0", true).unwrap();
        assert!(!later.update_available);
        assert!(!later.from_new_source);
        assert_eq!(*svc.adopt_source.lock().unwrap(), Adopt::Off);
    }
}

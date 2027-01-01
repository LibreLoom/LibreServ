//! Luna system health checks — the setup wizard's system check, the About
//! page's System Checks card, and the HDMI console's problem list.
//!
//! Every check lands as `passed`, `warning`, or `failed`. `failed` means Luna
//! can't safely keep files (it blocks setup); `warning` means one named
//! feature won't work (setup continues, the UI says what's missing).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rusqlite::Connection;
use serde::Serialize;
use serde_json::{Value, json};

use crate::drives::smart;
use crate::drives::summary;
use crate::net::NetworkStatus;
use crate::net::connect::ConnectStatus;

const MIN_FREE_BYTES: u64 = 512 * 1024 * 1024;

/// Seconds of slack before a clock earlier than the build counts as wrong —
/// covers build hosts with a slightly fast clock.
const CLOCK_BUILD_SLACK_SECS: i64 = 24 * 60 * 60;

pub const PASSED: &str = "passed";
pub const WARNING: &str = "warning";
pub const FAILED: &str = "failed";

#[derive(Debug, Clone, Serialize)]
pub struct HealthCheckResult {
    pub status: String,
    /// One sentence: the surface level of the row.
    pub message: String,
    /// The next level in: what still works, why, and what to do.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub more: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
    pub category: String,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct HealthCheckSummary {
    pub total_checks: usize,
    pub passed: usize,
    pub warnings: usize,
    pub failed: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct ComprehensiveHealthResponse {
    pub status: String,
    pub timestamp: i64,
    pub overall_pass: bool,
    pub checks: HashMap<String, HealthCheckResult>,
    pub summary: HealthCheckSummary,
}

#[derive(Debug, Clone, Serialize)]
pub struct PreflightResponse {
    pub checks: HashMap<String, HealthCheckResult>,
    /// False only when a check `failed` — warnings never block setup.
    pub healthy: bool,
    pub timestamp: i64,
}

#[derive(Clone)]
pub struct HealthCache {
    inner: Arc<Mutex<HealthCacheInner>>,
}

struct HealthCacheInner {
    cached: Option<(Instant, ComprehensiveHealthResponse)>,
    refreshing: bool,
}

impl Default for HealthCache {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(HealthCacheInner {
                cached: None,
                refreshing: false,
            })),
        }
    }
}

impl HealthCache {
    const TTL: Duration = Duration::from_secs(60);

    pub fn should_refresh(&self) -> bool {
        let guard = self.inner.lock().unwrap();
        match guard.cached.as_ref() {
            None => true,
            Some((at, _)) => at.elapsed() >= Self::TTL,
        }
    }

    pub fn get(&self) -> Option<ComprehensiveHealthResponse> {
        let guard = self.inner.lock().unwrap();
        guard.cached.as_ref().map(|(_, v)| v.clone())
    }

    pub fn set(&self, value: ComprehensiveHealthResponse) {
        let mut guard = self.inner.lock().unwrap();
        guard.cached = Some((Instant::now(), value));
        guard.refreshing = false;
    }

    pub fn mark_refreshing(&self) {
        self.inner.lock().unwrap().refreshing = true;
    }

    /// Something a check reads just changed (a backup started or stopped
    /// failing) — the next request recomputes instead of waiting out the TTL.
    pub fn invalidate(&self) {
        self.inner.lock().unwrap().cached = None;
    }
}

/// The system clock as the checks see it.
#[derive(Debug, Clone, Copy)]
pub struct ClockReading {
    pub now_unix: i64,
    /// Kernel NTP status (chrony clears STA_UNSYNC once it has synced).
    /// `None` when the platform can't say.
    pub synced: Option<bool>,
}

impl ClockReading {
    pub fn live() -> Self {
        Self {
            now_unix: crate::db::now_unix(),
            synced: kernel_clock_synced(),
        }
    }
}

/// Everything the non-core checks read outside the DB. Gather it before
/// taking the DB lock — `ConnectService::status` reads connect.json.
#[derive(Debug, Clone)]
pub struct Probes {
    pub clock: ClockReading,
    /// `None` skips the network check (tests, non-Linux).
    pub network: Option<NetworkStatus>,
    /// Present when Connect is bound or has a pairing/reachability problem.
    pub connect: Option<ConnectStatus>,
    pub usable_update_keys: usize,
    /// True while updates verify against the compiled-in LibreLoom release
    /// key. A custom source swaps the keys — flagged as a warning check.
    pub default_update_keys: bool,
    /// Booted from a Luna OS A/B slot — OS image updates apply here.
    pub on_luna_os: bool,
    /// Directories searched for helper programs (`$PATH`, same as `Command`).
    pub path_dirs: Vec<PathBuf>,
    /// The kernel's NTFS driver (`ntfs3`) is loaded, built in, or installed
    /// as a module — how Luna mounts NTFS drives.
    pub kernel_ntfs: bool,
    /// The Excalidraw editor chunk made it into the embedded web build.
    pub whiteboard_editor: bool,
    /// Excalidraw fonts made it into the embedded web build.
    pub whiteboard_fonts: bool,
    /// Finding documents by meaning (Model2Vec).
    pub meaning_search: SmartSearch,
    /// Finding photos by what they show (TinyCLIP).
    pub photo_search: SmartSearch,
    /// People in Photos (YuNet + AuraFace).
    pub people_photos: PeopleScan,
}

/// Whether People in Photos can scan on this Luna, and if not, why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PeopleScan {
    On,
    /// An Admin turned the feature off.
    Off,
    /// The worker or its models aren't in this image.
    NotInstalled,
    /// Off by design: the box has too little memory.
    LowMemory,
    /// Paused after repeated worker failures; the last error is diagnostics.
    Resting(Option<String>),
}

impl PeopleScan {
    fn detect(enabled: bool) -> Self {
        if !enabled {
            return Self::Off;
        }
        match crate::files::content::face_worker::off_reason() {
            None => Self::On,
            Some("low_memory") => Self::LowMemory,
            Some("failing") => Self::Resting(crate::files::content::face_worker::last_error()),
            Some(_) => Self::NotInstalled,
        }
    }
}

/// Whether one of search's model-based parts is on, and if not, why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SmartSearch {
    On,
    /// The model or its worker isn't in this image.
    NotInstalled,
    /// Off by design: the box has too little memory.
    LowMemory,
    /// Paused after repeated failures; the last error is for diagnostics.
    Resting(Option<String>),
}

impl SmartSearch {
    fn meaning() -> Self {
        match crate::files::content::meaning::off_reason() {
            None => Self::On,
            Some(_) => Self::NotInstalled,
        }
    }

    fn photos() -> Self {
        match crate::files::content::clip::off_reason() {
            None => Self::On,
            Some("low_memory") => Self::LowMemory,
            Some("failing") => Self::Resting(crate::files::content::clip::last_error()),
            Some(_) => Self::NotInstalled,
        }
    }
}

impl Probes {
    pub fn gather(
        connect: &crate::net::connect::ConnectService,
        updates: &crate::system::updates::UpdateService,
    ) -> Self {
        let proc_route = std::fs::read_to_string("/proc/net/route").unwrap_or_default();
        let network = crate::net::read_status(Path::new("/sys/class/net"), &proc_route);
        let cmdline = std::fs::read_to_string("/proc/cmdline").unwrap_or_default();
        Self {
            clock: ClockReading::live(),
            network: Some(network),
            connect: {
                let status = connect.status_for(false);
                (status.connect_active
                    || status.connect_error.is_some()
                    || status.connect_unreachable.is_some())
                .then_some(status)
            },
            usable_update_keys: updates.usable_key_count(),
            default_update_keys: updates.using_default_keys(),
            on_luna_os: cmdline
                .split_whitespace()
                .any(|t| t.starts_with("luna.slot=")),
            path_dirs: std::env::var_os("PATH")
                .map(|p| std::env::split_paths(&p).collect())
                .unwrap_or_default(),
            kernel_ntfs: kernel_has_ntfs(),
            whiteboard_editor: crate::system::staticweb::has_asset_named("excalidraw-", ".js"),
            whiteboard_fonts: crate::system::staticweb::has_files_under("excalidraw/fonts"),
            meaning_search: SmartSearch::meaning(),
            photo_search: SmartSearch::photos(),
            people_photos: PeopleScan::Off,
        }
    }

    pub fn from_state(state: &crate::AppState) -> Self {
        let enabled = {
            let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
            crate::photos::faces::enabled_in_db(&conn)
        };
        let mut probes = Self::gather(&state.connect, &state.updates);
        probes.people_photos = PeopleScan::detect(enabled);
        probes
    }

    fn has_program(&self, name: &str) -> bool {
        self.path_dirs
            .iter()
            .any(|dir| is_executable(&dir.join(name)))
    }

    fn missing<'a>(&self, names: &[&'a str]) -> Vec<&'a str> {
        names
            .iter()
            .copied()
            .filter(|n| !self.has_program(n))
            .collect()
    }
}

#[derive(Default)]
struct Checks(HashMap<String, HealthCheckResult>);

impl HealthCheckResult {
    fn more(&mut self, text: impl Into<String>) {
        self.more = Some(text.into());
    }
}

impl Checks {
    fn add(
        &mut self,
        name: &str,
        category: &str,
        status: &str,
        message: impl Into<String>,
        details: Option<Value>,
    ) -> &mut HealthCheckResult {
        self.0.insert(
            name.to_string(),
            HealthCheckResult {
                status: status.into(),
                message: message.into(),
                more: None,
                details,
                category: category.into(),
            },
        );
        self.0.get_mut(name).expect("just inserted")
    }

    fn into_response(self) -> PreflightResponse {
        let healthy = self.0.values().all(|c| c.status != FAILED);
        PreflightResponse {
            checks: self.0,
            healthy,
            timestamp: crate::db::now_unix(),
        }
    }
}

/// Checks that decide whether Luna can safely keep files: its database,
/// data and log folders, system disk space, and the clock. Cheap enough for
/// the HDMI console's 2-second loop (`thorough: false` skips the full
/// database scan and the flush to disk in the write tests).
pub fn run_core(
    data_dir: &Path,
    conn: &Connection,
    clock: ClockReading,
    thorough: bool,
) -> PreflightResponse {
    let mut checks = Checks::default();
    add_core_checks(&mut checks, data_dir, conn, clock, thorough);
    checks.into_response()
}

/// Every check that doesn't need a mounted drive — the setup wizard's list.
pub fn run_preflight(data_dir: &Path, conn: &Connection, probes: &Probes) -> PreflightResponse {
    let mut checks = Checks::default();
    add_core_checks(&mut checks, data_dir, conn, probes.clock, true);
    add_update_checks(&mut checks, data_dir, probes);
    add_network_checks(&mut checks, probes);
    add_feature_checks(&mut checks, data_dir, probes);
    add_drive_tool_checks(&mut checks, probes);
    checks.into_response()
}

fn add_core_checks(
    checks: &mut Checks,
    data_dir: &Path,
    conn: &Connection,
    clock: ClockReading,
    thorough: bool,
) {
    match database_state(conn, thorough) {
        DatabaseState::Ok => {
            checks.add(
                "database",
                "system",
                PASSED,
                "Accounts, sharing, and settings are readable.",
                None,
            );
        }
        DatabaseState::Unreadable => checks
            .add(
                "database",
                "system",
                FAILED,
                "Luna can't read its accounts, sharing, and settings.",
                None,
            )
            .more("Signing in and sharing may not work. Restart Luna, and if this keeps happening, contact support."),
        DatabaseState::Damaged => checks
            .add(
                "database",
                "system",
                FAILED,
                "Luna's record of accounts, sharing, and settings is damaged.",
                None,
            )
            .more("Signing in and sharing may not work, but the files on your drives aren't affected. Contact support."),
    }

    if path_writable(data_dir, thorough) {
        checks.add(
            "data_path_writable",
            "storage",
            PASSED,
            "Luna can save to its data folder.",
            None,
        );
    } else {
        checks
            .add(
                "data_path_writable",
                "storage",
                FAILED,
                "Luna can't save accounts, settings, or sign-ins.",
                None,
            )
            .more("Luna can't write to its data folder, which can mean its system disk is full or failing. Contact support.");
    }

    if path_writable(&data_dir.join("logs"), thorough) {
        checks.add(
            "logs_path_writable",
            "storage",
            PASSED,
            "Luna can save its logs.",
            None,
        );
    } else {
        checks
            .add(
                "logs_path_writable",
                "storage",
                WARNING,
                "Luna can't save its logs.",
                None,
            )
            .more("Logs are Luna's record of what it did, used to figure out problems later. Everything else still works.");
    }

    let free = summary::disk_space(data_dir).map(|s| s.free_bytes);
    let details = free.map(|free| json!({ "free_bytes": free, "free_human": human_bytes(free) }));
    match free {
        Some(free) if free >= MIN_FREE_BYTES => {
            checks.add(
                "disk_space",
                "system",
                PASSED,
                format!("{} free on Luna's system disk.", human_bytes(free)),
                details,
            );
        }
        Some(_) => checks
            .add(
                "disk_space",
                "system",
                FAILED,
                "Luna's system disk is almost full, so Luna may stop working.",
                details,
            )
            .more("This disk holds Luna's accounts and settings, not your files. To clear temporary files, select Free up space in Settings -> About -> System checks."),
        None => checks
            .add(
                "disk_space",
                "system",
                FAILED,
                "Luna can't tell if it has room for accounts and settings.",
                None,
            )
            .more("Luna couldn't read how much space is free on its system disk, where it keeps accounts and settings. Contact support."),
    }

    let build_unix: i64 = env!("LUNA_BUILD_UNIX").parse().unwrap_or(0);
    add_clock_check(checks, clock, build_unix);
}

enum DatabaseState {
    Ok,
    Unreadable,
    Damaged,
}

/// `luna.db` is small (users, shares, jobs — file indexes live on each
/// drive), so a full `quick_check` is cheap outside the console loop.
fn database_state(conn: &Connection, thorough: bool) -> DatabaseState {
    if conn
        .query_row("SELECT count(*) FROM meta", [], |r| r.get::<_, i64>(0))
        .is_err()
    {
        return DatabaseState::Unreadable;
    }
    if !thorough {
        return DatabaseState::Ok;
    }
    match conn.query_row("PRAGMA quick_check(1)", [], |r| r.get::<_, String>(0)) {
        Ok(result) if result == "ok" => DatabaseState::Ok,
        Ok(_) => DatabaseState::Damaged,
        Err(_) => DatabaseState::Unreadable,
    }
}

fn add_clock_check(checks: &mut Checks, clock: ClockReading, build_unix: i64) {
    if clock.now_unix < build_unix - CLOCK_BUILD_SLACK_SECS {
        checks
            .add(
                "clock",
                "system",
                FAILED,
                format!("The clock is wrong: it says {}.", ymd(clock.now_unix)),
                None,
            )
            .more("That date is before this version of Luna was made, so new and changed files get wrong dates, and updates and Luna Connect may fail. Luna sets its clock over the internet, so make sure your router or modem is online.");
        return;
    }
    match clock.synced {
        Some(false) => checks
            .add(
                "clock",
                "system",
                WARNING,
                "The clock may be off.",
                None,
            )
            .more("Luna sets its clock over the internet and hasn't managed to yet, so new and changed files may get wrong dates. Check that your router or modem is online, then check again in a minute."),
        Some(true) => {
            checks.add(
                "clock",
                "system",
                PASSED,
                "The clock is set over the internet.",
                None,
            );
        }
        None => {
            checks.add(
                "clock",
                "system",
                PASSED,
                format!("The clock says {}.", ymd(clock.now_unix)),
                None,
            );
        }
    }
}

fn add_update_checks(checks: &mut Checks, data_dir: &Path, probes: &Probes) {
    if probes.usable_update_keys > 0 {
        checks.add(
            "update_signing",
            "system",
            PASSED,
            "Luna can confirm that updates really come from LibreLoom.",
            None,
        );
    } else {
        checks
            .add(
                "update_signing",
                "system",
                WARNING,
                "Luna can't install updates.",
                None,
            )
            .more("Luna checks every update with a signing key to prove it comes from LibreLoom, and it has no usable key. To fix this, go to Settings -> About -> Advanced -> Update source -> Edit update source, choose Use defaults, then Save changes.");
    }

    if !probes.default_update_keys {
        checks.add(
            "update_source",
            "system",
            WARNING,
            "Luna checks updates with a different signing key than the built-in one.",
            None,
        )
        .more("An Admin changed Settings -> About -> Advanced -> Update source, so Luna checks updates only with the keys saved there. If this was not on purpose, choose Use defaults there, then Save changes.");
    }

    if probes.on_luna_os {
        // Every program the OS updater runs. Missing one must be visible here,
        // not only when an Admin taps Install update and it fails halfway.
        let missing = probes.missing(&[
            "findfs",
            "blkid",
            "lsblk",
            "findmnt",
            "grub-editenv",
            "mount",
            "umount",
            "fsck.fat",
            "e2fsck",
            "tune2fs",
            "e2label",
            "blockdev",
            "reboot",
        ]);
        if missing.is_empty() {
            checks.add(
                "os_update_tools",
                "system",
                PASSED,
                "Luna can install updates to its operating system.",
                None,
            );
        } else {
            checks
                .add(
                    "os_update_tools",
                    "system",
                    WARNING,
                    "Luna can't install updates to its operating system.",
                    Some(json!({ "missing": missing })),
                )
                .more("The operating system is the software Luna runs on, and a tool Luna needs to update it is missing. Install Luna again from a USB stick, or ask support.");
        }

        // The daemon only offers an OS image when it can compare the feed's
        // image with the one this box runs. A lost record silently leaves the
        // box reporting "up to date" forever, so it gets its own row.
        if !os_image_hash_recorded(data_dir) {
            checks
                .add(
                    "os_update_record",
                    "system",
                    WARNING,
                    "Luna can't confirm which system software it is running, so system updates may not install.",
                    None,
                )
                .more("The record that matches the installed system is missing or damaged on Luna's data disk. Install Luna again from a USB stick to restore it.");
        }
    }
}

/// True when the data disk holds a well-formed `os-image.sha256` for the
/// system Luna is running.
fn os_image_hash_recorded(data_dir: &Path) -> bool {
    std::fs::read_to_string(data_dir.join("os-image.sha256"))
        .map(|raw| {
            let hash = raw.trim();
            hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit())
        })
        .unwrap_or(false)
}

fn add_network_checks(checks: &mut Checks, probes: &Probes) {
    if let Some(net) = &probes.network {
        let (status, message, more) = if !net.ethernet_connected && !net.wifi_connected {
            (
                WARNING,
                "Luna isn't connected to your network.",
                Some("Plug it into your router or modem with the included RJ45 (ethernet) cable."),
            )
        } else if net.ipv4.is_empty() {
            (
                WARNING,
                "Luna isn't connected to your network yet.",
                Some(
                    "It's plugged in, but your router or modem hasn't given it an address. Wait a minute and check again; if it stays like this, restart your router or modem.",
                ),
            )
        } else if !net.has_default_route {
            (
                WARNING,
                "Luna can't reach the internet.",
                Some(
                    "Updates, setting the clock, and Luna Connect (remote access and offsite backup) need the internet. Luna still works on your home network; check that your router or modem is online.",
                ),
            )
        } else {
            (
                PASSED,
                "Connected to your router or modem, with a path to the internet.",
                None,
            )
        };
        let row = checks.add("network", "network", status, message, None);
        if let Some(more) = more {
            row.more(more);
        }
    }

    let Some(connect) = &probes.connect else {
        return;
    };
    if let Some(err) = &connect.connect_error {
        checks
            .add(
                "connect",
                "network",
                WARNING,
                "Remote access and offsite backup don't work.",
                None,
            )
            .more(err.clone());
    } else if let Some(err) = &connect.connect_unreachable {
        checks
            .add(
                "connect",
                "network",
                WARNING,
                "Luna Connect isn't working for this Luna right now.",
                None,
            )
            .more(format!(
                "{err} Until then, offsite backups may not upload, and changes made in Luna Connect don't reach this Luna."
            ));
    } else {
        checks.add(
            "connect",
            "network",
            PASSED,
            "Linked to Luna Connect.",
            None,
        );
    }

    let addresses = crate::net::addresses::access_addresses(connect, &[], false);
    let Some(remote) = addresses.remote else {
        return;
    };
    let hostname = remote.host.as_str();
    if let Some(err) = &connect.tunnel_error {
        checks
            .add(
                "remote_access",
                "network",
                WARNING,
                format!("Luna can't be opened at {hostname} from outside your home."),
                Some(json!({ "hostname": hostname })),
            )
            .more(format!("{err} Luna still works on your home network."));
    } else {
        checks.add(
            "remote_access",
            "network",
            PASSED,
            format!("Luna can be opened from anywhere at {hostname}."),
            Some(json!({ "hostname": hostname })),
        );
    }
}

/// EuroOffice pieces shared by every editor, then each editor's own engine.
const OFFICE_SHARED: &[&str] = &[
    "web-apps/apps/api/documents/api.js",
    "x2t/x2t.js",
    "x2t/x2t.wasm",
];
/// Each editor's engine, what it opens, and example file types.
const OFFICE_EDITORS: &[(&str, &str, &str)] = &[
    ("sdkjs/word/sdk-all-min.js", "documents", ".docx and .odt"),
    (
        "sdkjs/cell/sdk-all-min.js",
        "spreadsheets",
        ".xlsx and .ods",
    ),
    (
        "sdkjs/slide/sdk-all-min.js",
        "presentations",
        ".pptx and .odp",
    ),
];

const FILES_KEPT: &str = "Your files are still on your drives and can be downloaded.";

fn add_feature_checks(checks: &mut Checks, data_dir: &Path, probes: &Probes) {
    // Appliance packs come from the active image; development runs can use
    // data-directory copies. Ask `packs` for the appropriate location.
    let office = crate::packs::dir(data_dir, "eurooffice");
    let all_nouns: Vec<&str> = OFFICE_EDITORS.iter().map(|(_, noun, _)| *noun).collect();
    let mut missing: Vec<&str> = OFFICE_SHARED
        .iter()
        .copied()
        .filter(|rel| !office.join(rel).is_file())
        .collect();
    if !office.join("fonts").is_dir() {
        missing.push("fonts/");
    }
    let broken: Vec<(&str, &str, &str)> = OFFICE_EDITORS
        .iter()
        .copied()
        .filter(|(rel, _, _)| !office.join(rel).is_file())
        .collect();
    missing.extend(broken.iter().map(|(rel, _, _)| *rel));
    let shared_broken = !office.is_dir() || missing.len() > broken.len();
    if missing.is_empty() {
        checks.add(
            "office_pack",
            "features",
            PASSED,
            "Documents, spreadsheets, and presentations open and can be edited.",
            None,
        );
    } else if shared_broken || broken.len() == OFFICE_EDITORS.len() {
        let why = if office.is_dir() {
            "is missing parts"
        } else {
            "isn't installed"
        };
        checks
            .add(
                "office_pack",
                "features",
                WARNING,
                format!("Luna can't open or edit {}.", or_list(&all_nouns)),
                Some(json!({ "missing": missing })),
            )
            .more(format!(
                "The office pack Luna uses for .docx, .xlsx, and .pptx files {why}. {FILES_KEPT}"
            ));
    } else {
        let nouns: Vec<&str> = broken.iter().map(|(_, noun, _)| *noun).collect();
        let exts: Vec<&str> = broken.iter().map(|(_, _, ext)| *ext).collect();
        let working: Vec<&str> = all_nouns
            .iter()
            .copied()
            .filter(|n| !nouns.contains(n))
            .collect();
        checks
            .add(
                "office_pack",
                "features",
                WARNING,
                format!("Luna can't open or edit {}.", or_list(&nouns)),
                Some(json!({ "missing": missing })),
            )
            .more(format!(
                "Part of the office pack Luna uses for {} files is missing. {} still open, and every file can still be downloaded.",
                exts.join(" or "),
                upper_first(&join_list(&working)),
            ));
    }

    let drawio = crate::packs::dir(data_dir, "drawio");
    let marker_ok = std::fs::read_to_string(drawio.join("pack.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .is_some_and(|v| v.get("pack").and_then(Value::as_str) == Some("luna-drawio"));
    if marker_ok && drawio.join("index.html").is_file() {
        checks.add(
            "diagram_pack",
            "features",
            PASSED,
            "Diagrams (.drawio files) can be opened and edited.",
            None,
        );
    } else {
        checks
            .add(
                "diagram_pack",
                "features",
                WARNING,
                "Luna can't open or edit diagrams.",
                None,
            )
            .more(format!(
                "Diagrams (.drawio files) need the diagram pack, which is missing. {FILES_KEPT}"
            ));
    }

    match (probes.whiteboard_editor, probes.whiteboard_fonts) {
        (true, true) => {
            checks.add(
                "whiteboard",
                "features",
                PASSED,
                "Whiteboards (.excalidraw files) can be opened and edited.",
                None,
            );
        }
        (true, false) => checks
            .add(
                "whiteboard",
                "features",
                WARNING,
                "Whiteboard text shows in a plain font.",
                None,
            )
            .more("This version of Luna was built without the hand-drawn whiteboard fonts. Whiteboards still open and can be edited."),
        (false, _) => checks
            .add(
                "whiteboard",
                "features",
                WARNING,
                "Luna can't open or edit whiteboards.",
                None,
            )
            .more(format!("This version of Luna was built without the editor for whiteboards (.excalidraw files). {FILES_KEPT}")),
    }

    let missing = probes.missing(&["ffmpeg", "ffprobe"]);
    let effect = match missing.as_slice() {
        [] => None,
        ["ffmpeg"] => Some((
            "Videos get no preview pictures.",
            "Photos shows a preview picture for each video, made with a video tool that's missing.",
        )),
        ["ffprobe"] => Some((
            "Photos can't show how long videos are.",
            "Luna reads each video's length with a video tool that's missing.",
        )),
        _ => Some((
            "Videos get no preview pictures or length.",
            "Photos shows these for each video, made with video tools that are missing.",
        )),
    };
    match effect {
        None => {
            checks.add(
                "video_tools",
                "features",
                PASSED,
                "Videos get preview pictures in Photos.",
                None,
            );
        }
        Some((effect, why)) => checks
            .add(
                "video_tools",
                "features",
                WARNING,
                effect,
                Some(json!({ "missing": missing })),
            )
            .more(format!("{why} Videos can still be played and downloaded.")),
    }

    if probes.has_program("heif-dec") || probes.has_program("heif-convert") {
        checks.add(
            "heic_tools",
            "features",
            PASSED,
            "iPhone and AVIF photos show in Photos and Files.",
            None,
        );
    } else {
        checks
            .add(
                "heic_tools",
                "features",
                WARNING,
                "Luna can't show iPhone and AVIF photos.",
                Some(json!({ "missing": ["heif-dec", "heif-convert"] })),
            )
            .more("iPhones save photos as HEIC (.heic files), and some cameras and apps use AVIF (.avif files). The tool Luna uses to show them is missing. The photos are still on your drives and can be downloaded.");
    }

    add_search_checks(checks, probes);
}

/// Searching inside files, by meaning, and by what photos show. Names are
/// always searchable; these rows say what else search can do here.
fn add_search_checks(checks: &mut Checks, probes: &Probes) {
    let pdf = probes.has_program("pdftotext");
    let ocr = probes.has_program("tesseract");
    let scans = ocr && probes.has_program("pdftoppm");
    let missing = probes.missing(&["pdftotext", "pdftoppm", "tesseract"]);
    match (pdf, ocr, scans) {
        (true, true, true) => {
            checks.add(
                "search_inside",
                "features",
                PASSED,
                "Search finds words inside documents, scans, and screenshots.",
                None,
            );
        }
        (true, _, _) => checks
            .add(
                "search_inside",
                "features",
                WARNING,
                "Search can't read text in scans, screenshots, or photos.",
                Some(json!({ "missing": missing })),
            )
            .more("The tool Luna uses to read printed text in pictures (OCR) is missing. Search still finds words inside documents, and every file by its name."),
        (false, true, _) => checks
            .add(
                "search_inside",
                "features",
                WARNING,
                "Search can't look inside PDFs.",
                Some(json!({ "missing": missing })),
            )
            .more("The tool Luna uses to read PDFs is missing. Search still finds PDFs by name, and words inside other documents."),
        (false, false, _) => checks
            .add(
                "search_inside",
                "features",
                WARNING,
                "Search can't look inside PDFs, scans, or screenshots.",
                Some(json!({ "missing": missing })),
            )
            .more("The tools Luna uses to read PDFs and printed text in pictures are missing. Search still finds words inside other documents, and every file by its name."),
    }

    match &probes.meaning_search {
        SmartSearch::On => {
            checks.add(
                "meaning_search",
                "features",
                PASSED,
                "Search also finds documents about what you type, in other words.",
                None,
            );
        }
        _ => checks
            .add(
                "meaning_search",
                "features",
                WARNING,
                "Search finds only the exact words you type.",
                None,
            )
            .more("The language model that matches documents by meaning isn't installed on this Luna. Searching by name and by the words inside files still works."),
    }

    const PHOTOS_STILL: &str = "Photos are still found by name, date, place, and any text in them.";
    match &probes.photo_search {
        SmartSearch::On => {
            checks.add(
                "photo_search",
                "features",
                PASSED,
                "Search finds photos by what they show.",
                None,
            );
        }
        SmartSearch::LowMemory => {
            checks
                .add(
                    "photo_search",
                    "features",
                    PASSED,
                    "Photo search is off, so this Luna stays fast.",
                    None,
                )
                .more(format!(
                    "Finding photos by what they show needs at least 1.5 GB of memory, and this Luna has less. {PHOTOS_STILL}"
                ));
        }
        SmartSearch::NotInstalled => checks
            .add(
                "photo_search",
                "features",
                WARNING,
                "Search can't find photos by what they show.",
                None,
            )
            .more(format!(
                "The photo model isn't installed on this Luna. {PHOTOS_STILL}"
            )),
        SmartSearch::Resting(error) => checks
            .add(
                "photo_search",
                "features",
                WARNING,
                "Photo search is paused after errors.",
                error.as_ref().map(|e| json!({ "last_error": e })),
            )
            .more(format!(
                "It failed several times in a row, so Luna paused it for half an hour and will try again. {PHOTOS_STILL}"
            )),
    }

    const PEOPLE_STILL: &str =
        "Photos still work and can still be searched by name, date, place, and text.";
    match &probes.people_photos {
        PeopleScan::On => {
            checks.add(
                "people_photos",
                "features",
                PASSED,
                "Luna can find people in photos.",
                None,
            );
        }
        PeopleScan::Off => {
            checks
                .add(
                    "people_photos",
                    "features",
                    PASSED,
                    "Finding people in photos is off.",
                    None,
                )
                .more(format!(
                    "An Admin turned it off in Settings -> Security; existing faces and names are kept. {PEOPLE_STILL}"
                ));
        }
        PeopleScan::LowMemory => {
            checks
                .add(
                    "people_photos",
                    "features",
                    PASSED,
                    "Finding people in photos is off, so this Luna stays fast.",
                    None,
                )
                .more(format!(
                    "Finding people in photos needs at least 1 GB of memory, and this Luna has less. {PEOPLE_STILL}"
                ));
        }
        PeopleScan::NotInstalled => {
            checks
                .add(
                    "people_photos",
                    "features",
                    WARNING,
                    "Luna can't find people in photos.",
                    None,
                )
                .more(format!(
                    "The face models aren't installed on this Luna. {PEOPLE_STILL}"
                ));
        }
        PeopleScan::Resting(error) => {
            checks
                .add(
                    "people_photos",
                    "features",
                    WARNING,
                    "Finding people in photos is paused after errors.",
                    error.as_ref().map(|e| json!({ "last_error": e })),
                )
                .more(format!(
                    "It failed several times in a row, so Luna paused it for half an hour and will try again. {PEOPLE_STILL}"
                ));
        }
    }
}

fn add_drive_tool_checks(checks: &mut Checks, probes: &Probes) {
    let missing = probes.missing(&["blkid", "mount", "umount"]);
    let cant_add = missing.iter().any(|p| *p != "umount");
    let cant_eject = missing.contains(&"umount");
    if missing.is_empty() {
        checks.add(
            "drive_tools",
            "drives",
            PASSED,
            "Luna can add and eject drives.",
            None,
        );
    } else {
        let message = match (cant_add, cant_eject) {
            (true, true) => "Luna can't add or eject drives.",
            (true, false) => "Luna can't add drives.",
            _ => "Luna can't eject drives.",
        };
        let row = checks.add(
            "drive_tools",
            "drives",
            WARNING,
            message,
            Some(json!({ "missing": missing })),
        );
        let why: Vec<&str> = missing
            .iter()
            .filter_map(|p| match *p {
                "blkid" => Some("Luna can't tell how drives are formatted."),
                "mount" => Some("Luna can't open drives or show their files."),
                _ => None,
            })
            .collect();
        if why.is_empty() {
            row.more(
                "Luna can't disconnect drives safely, so only unplug a drive while Luna is off.",
            );
        } else {
            row.more(why.join(" "));
        }
    }

    // NTFS mounts use the kernel's ntfs3 driver (see drives::mount).
    if probes.kernel_ntfs {
        checks.add(
            "ntfs_support",
            "drives",
            PASSED,
            "Luna can open drives formatted as NTFS, the format Windows uses for its own drives.",
            None,
        );
    } else {
        checks
            .add(
                "ntfs_support",
                "drives",
                WARNING,
                "Luna can't open drives formatted as NTFS.",
                Some(json!({ "missing": ["ntfs3"] })),
            )
            .more("NTFS is the format Windows uses for its own drives and often for external hard drives. Drives in other formats, like exFAT or FAT32, still work.");
    }

    if probes.has_program("smartctl") {
        checks.add(
            "smart_tool",
            "drives",
            PASSED,
            "Luna can read health reports from hard drives.",
            None,
        );
    } else {
        checks
            .add(
                "smart_tool",
                "drives",
                WARNING,
                "Luna can't warn you when a hard drive reports a problem.",
                Some(json!({ "missing": ["smartctl"] })),
            )
            .more("Hard drives keep a health report that can show trouble before files are lost, and the tool Luna reads it with is missing. SSDs and USB sticks aren't affected.");
    }

    if probes.has_program("fstrim") {
        checks.add(
            "trim_tool",
            "drives",
            PASSED,
            "Luna can run its weekly SSD (solid-state drive) upkeep.",
            None,
        );
    } else {
        checks
            .add(
                "trim_tool",
                "drives",
                WARNING,
                "Luna can't do its weekly SSD upkeep.",
                Some(json!({ "missing": ["fstrim"] })),
            )
            .more("SSDs (solid-state drives) need to be told which space is free, or some get slower over time. Hard drives aren't affected.");
    }
}

/// The folder's own name, or `fallback` when the path has none.
fn folder_name(row: &crate::db::ProtectionRow, fallback: &str) -> String {
    row.source_path
        .trim_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| fallback.to_string())
}

/// Backup rows (category `backups`): one per drive or offsite backup, plus a
/// row for each person on an offsite backup's access list who has no recovery
/// phrase. Warnings only — a backup problem never blocks setup or marks Luna
/// unhealthy, but it must never go unseen.
pub fn backup_checks(
    conn: &Connection,
    now: i64,
    db: Option<&crate::Db>,
) -> HashMap<String, HealthCheckResult> {
    let first_upload = |row: &crate::db::ProtectionRow| {
        db.is_some_and(|db| {
            crate::backup::offsite::run::unlocked_first_upload_in_progress(db, conn, row)
        })
    };
    use crate::backup::drive_backup::state as drive_state;
    use crate::backup::status::{BackupState, ago};
    let mut checks = Checks::default();
    let last = |at: i64| if at > 0 { ago(at, now) } else { "never".into() };
    let drive_label = |id: &str| {
        crate::db::get_drive(conn, id)
            .ok()
            .flatten()
            .map(|d| d.label)
            .filter(|l| !l.trim().is_empty())
            .unwrap_or_else(|| "a drive that's not connected".into())
    };

    for row in crate::db::list_protections(conn).unwrap_or_default() {
        // Private items are only reported on their owner's line (see below).
        if row.kind != crate::db::PROTECTION_DRIVE || !row.private_owner.is_empty() {
            continue;
        }
        // A larger folder's backup holds these files, so this one is meant to stand still.
        if row.state != crate::db::PROTECTION_PAUSED
            && crate::backup::drive_backup::covered_by(conn, &row).is_some()
        {
            continue;
        }
        let folder = folder_name(&row, &drive_label(&row.source_drive));
        let target = drive_label(&row.target_drive);
        let details = json!({
            "folder": folder,
            "target_drive": target,
            "last_ok_at": row.last_ok_at,
        });
        let name = format!("drive_backup_{}", row.id);
        let last_copy = format!("Last good copy: {}.", last(row.last_ok_at));
        if row.state == crate::db::PROTECTION_PAUSED {
            let reason = if row.stop_reason.trim().is_empty() {
                "Resume this backup to start backing up again."
            } else {
                &row.stop_reason
            };
            checks
                .add(
                    &name,
                    "backups",
                    WARNING,
                    format!("{folder}'s backup is paused."),
                    Some(details),
                )
                .more(reason);
            continue;
        }
        if row.state == "stopped" || row.state == "source_gone" {
            // Final, not a failure: a person chose it or the folder is gone.
            let reason = if row.stop_reason.trim().is_empty() {
                "Luna didn't save a reason.".to_string()
            } else {
                row.stop_reason.clone()
            };
            checks.add(
                &name,
                "backups",
                PASSED,
                format!("{folder}'s backup is stopped: {reason}"),
                Some(details),
            );
            continue;
        }
        match drive_state(&row, now) {
            BackupState::Ok => {
                let mut ok_details = details;
                if !row.notes.is_empty() {
                    ok_details["notes"] = json!(row.notes);
                }
                let message = if row.last_ok_at > 0 {
                    format!(
                        "{folder} was backed up to {target} {}.",
                        ago(row.last_ok_at, now)
                    )
                } else {
                    format!("Luna will back up {folder} to {target} soon.")
                };
                checks.add(&name, "backups", PASSED, message, Some(ok_details));
            }
            BackupState::Failing => {
                checks
                    .add(
                        &name,
                        "backups",
                        WARNING,
                        format!("The backup of {folder} on {target} is out of date."),
                        Some(details),
                    )
                    .more(format!("{} {last_copy}", row.last_error));
            }
            BackupState::Stale => {
                let why = if row.last_error.is_empty() {
                    "Luna backs it up every 30 minutes while it's on.".to_string()
                } else {
                    row.last_error.clone()
                };
                checks
                    .add(
                        &name,
                        "backups",
                        WARNING,
                        format!("{folder} hasn't been backed up to {target} in over a day."),
                        Some(details),
                    )
                    .more(format!("{why} {last_copy}"));
            }
        }
    }

    for row in crate::db::list_protections(conn).unwrap_or_default() {
        if row.kind != crate::db::PROTECTION_OFFSITE || !row.private_owner.is_empty() {
            continue;
        }
        if crate::backup::drive_backup::covered_by(conn, &row).is_some() {
            continue;
        }
        let folder = folder_name(&row, &drive_label(&row.source_drive));
        let name = format!("offsite_backup_{}", row.id);
        let uploading = first_upload(&row);
        let details = json!({ "folder": folder, "last_ok_at": row.last_ok_at });
        let last_copy = format!("Last full backup: {}.", last(row.last_ok_at));
        if row.state == "stopped" || row.state == "source_gone" {
            let reason = if row.stop_reason.trim().is_empty() {
                "Luna didn't save a reason.".to_string()
            } else {
                row.stop_reason.clone()
            };
            checks.add(
                &name,
                "backups",
                PASSED,
                format!("{folder}'s offsite backup is stopped: {reason}"),
                Some(details),
            );
        } else if !uploading
            && !row.last_error.is_empty()
            && matches!(
                crate::backup::offsite::ops::state(&row, now),
                BackupState::Failing
            )
        {
            checks
                .add(
                    &name,
                    "backups",
                    WARNING,
                    format!("Offsite backup of {folder} is out of date."),
                    Some(details),
                )
                .more(format!("{} {last_copy}", row.last_error));
        } else if !uploading && now - row.last_ok_at.max(row.created_at) >= 2 * 86_400 {
            checks
                .add(
                    &name,
                    "backups",
                    WARNING,
                    format!("Offsite backup of {folder} hasn't run in 2 days."),
                    Some(details),
                )
                .more(format!("Luna tries again every 6 hours. {last_copy}"));
        } else if let Some(problem) = crate::backup::offsite::ops::last_check_problem(conn, &row.id)
        {
            checks
                .add(
                    &name,
                    "backups",
                    WARNING,
                    format!("The last check of {folder}'s offsite backup found problems."),
                    Some(details),
                )
                .more(problem);
        } else {
            let message = if uploading {
                format!("Luna is backing up {folder} offsite for the first time.")
            } else if row.last_ok_at > 0 {
                format!(
                    "{folder} was backed up offsite {}.",
                    ago(row.last_ok_at, now)
                )
            } else {
                format!("Luna will back up {folder} offsite soon.")
            };
            checks.add(&name, "backups", PASSED, message, Some(details));
        }

        let access: crate::backup::access_list::AccessList = if row.access_json.trim().is_empty() {
            Default::default()
        } else {
            serde_json::from_str(&row.access_json).unwrap_or_default()
        };
        for user in crate::db::list_users(conn).unwrap_or_default() {
            let listed = access.users.contains(&user.id) || (access.admins && user.role == "admin");
            let has_phrase = crate::db::get_user_keys(conn, &user.id)
                .ok()
                .flatten()
                .is_some_and(|k| k.phrase_set_at > 0);
            if !listed || has_phrase {
                continue;
            }
            let who = if user.display_name.trim().is_empty() {
                user.username.clone()
            } else {
                user.display_name.clone()
            };
            let phrase_name = format!("offsite_phrase_{}_{}", row.id, user.id);
            checks
                .add(
                    &phrase_name,
                    "backups",
                    WARNING,
                    format!("{who} hasn't set a recovery phrase, so they can't open this offsite backup."),
                    Some(json!({ "folder": folder, "user_id": user.id })),
                )
                .more("Without a recovery phrase, this person can't get their files back from offsite.");
        }
    }

    // Private items: one check per owner, counted but never named.
    let mut tallies: std::collections::BTreeMap<String, (usize, usize, bool)> =
        std::collections::BTreeMap::new();
    for row in crate::db::list_protections(conn).unwrap_or_default() {
        if row.private_owner.is_empty() {
            continue;
        }
        let tally = tallies.entry(row.private_owner.clone()).or_default();
        tally.0 += 1;
        let uploading = first_upload(&row);
        tally.2 |= uploading;
        if row_needs_look(conn, &row, now, uploading) {
            tally.1 += 1;
        }
    }
    for (owner, (total, needs_look, uploading)) in tallies {
        let active_name =
            if crate::private::owner_state(conn, &owner) == crate::private::OwnerState::Active {
                crate::db::get_user(conn, &owner).ok().flatten().map(|u| {
                    if u.display_name.trim().is_empty() {
                        u.username
                    } else {
                        u.display_name
                    }
                })
            } else {
                None
            };
        let deleted = active_name.is_none();
        let name = active_name.unwrap_or_else(|| "a deleted user".into());
        let start = if deleted {
            "A deleted user".to_string()
        } else {
            name.clone()
        };
        let id = format!("private_backups_{owner}");
        let details = json!({ "backups": total, "needs_look": needs_look });
        if needs_look == 0 {
            let message = if uploading {
                format!("Luna is backing up private items for {name}.")
            } else {
                format!("{start}'s private items are backed up.")
            };
            checks.add(&id, "backups", PASSED, message, Some(details));
            continue;
        }
        let message = if needs_look == 1 {
            format!("1 of {name}'s private items needs a look.")
        } else {
            format!("{needs_look} of {name}'s private items need a look.")
        };
        let more = if deleted {
            "An Admin can remove them on Home: Backups -> See all backups.".to_string()
        } else {
            format!("Only {name} can see which and why.")
        };
        checks
            .add(&id, "backups", WARNING, message, Some(details))
            .more(more);
    }
    checks.0
}

/// Whether a backup row needs someone's attention. Mirrors the warnings the drive and offsite
/// loops raise: a stopped or gone row is final, and a paused, failing, or
/// out-of-date backup needs a look. Only private rows reach this, and a private folder is never held
/// by a bigger backup, so it always answers for itself.
fn row_needs_look(
    conn: &Connection,
    row: &crate::db::ProtectionRow,
    now: i64,
    uploading: bool,
) -> bool {
    use crate::backup::drive_backup::state as drive_state;
    use crate::backup::status::BackupState;
    if row.state == "stopped" || row.state == "source_gone" {
        return false;
    }
    if row.kind == crate::db::PROTECTION_DRIVE {
        return row.state == crate::db::PROTECTION_PAUSED
            || !matches!(drive_state(row, now), BackupState::Ok);
    }
    (!uploading
        && ((!row.last_error.is_empty()
            && matches!(
                crate::backup::offsite::ops::state(row, now),
                BackupState::Failing
            ))
            || now - row.last_ok_at.max(row.created_at) >= 2 * 86_400))
        || crate::backup::offsite::ops::last_check_problem(conn, &row.id).is_some()
}

/// The mail inside this Luna's email backups, as the two search rows see it:
/// how many backups the mounted drives hold, whether their own
/// "Search this backup from anywhere" and "Read text in attachments" switches
/// let their mail in, and whether the file can be read at all.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct MailIndexing {
    backups: usize,
    searchable: usize,
    kept_out: usize,
    attachments_off: usize,
    unreadable: usize,
}

impl MailIndexing {
    /// Read every mounted drive's backup registry. The switches live in each
    /// backup file; `photos::backup_indexing` reads and caches them by the
    /// file's length and mtime, so a settings change is seen at once.
    fn read(drives: &[crate::db::DriveRow]) -> Self {
        let mut mail = Self::default();
        for drive in drives {
            if drive.mount_point.is_empty() || drive.state == "missing" || drive.state == "ejected"
            {
                continue;
            }
            let root = Path::new(&drive.mount_point);
            let Ok(conn) = crate::drives::drive_db::open(root) else {
                continue;
            };
            for entry in crate::mailbak::registry::list(&conn).unwrap_or_default() {
                let rel = &entry.rel_path;
                let path = root.join(crate::private::disk_rel(root, rel));
                // A zero-byte file is one the create kind just made, before
                // the wizard wrote a schema: it holds no mail yet.
                if !path.metadata().is_ok_and(|m| m.is_file() && m.len() > 0) {
                    continue;
                }
                mail.backups += 1;
                match crate::photos::backup_indexing(root, rel) {
                    Some(switches) if switches.search => {
                        mail.searchable += 1;
                        if !switches.ocr {
                            mail.attachments_off += 1;
                        }
                    }
                    Some(_) => mail.kept_out += 1,
                    None => mail.unreadable += 1,
                }
            }
        }
        mail
    }

    /// "your email backup" or "your 3 email backups".
    fn of_yours(&self, n: usize) -> String {
        if n == 1 {
            "your email backup".to_string()
        } else {
            format!("your {n} email backups")
        }
    }

    fn plural(&self, n: usize, one: &str, many: &str) -> String {
        if n == 1 {
            format!("1 {one}")
        } else {
            format!("{n} {many}")
        }
    }

    fn its(&self, n: usize) -> &'static str {
        if n == 1 { "its" } else { "their" }
    }

    /// The level under `search_inside`. The passing row has no explanation of
    /// its own, so the mail state goes there; a warning keeps its own text.
    fn search_note(&self) -> Option<String> {
        if self.backups == 0 {
            return None;
        }
        let mut note = if self.searchable == 0 && self.kept_out == 0 {
            format!(
                "Luna can't read {}, so {} mail isn't searchable.",
                self.of_yours(self.backups),
                self.its(self.backups)
            )
        } else if self.searchable == 0 {
            format!(
                "Mail in {} is kept out of search.",
                self.of_yours(self.backups)
            )
        } else if self.kept_out == 0 && self.unreadable == 0 {
            if self.attachments_off == 0 {
                format!(
                    "Mail and attachments in {} are searchable too.",
                    self.of_yours(self.backups)
                )
            } else {
                format!("Mail in {} is searchable too.", self.of_yours(self.backups))
            }
        } else {
            format!(
                "Mail in {} of {} is searchable.",
                self.searchable,
                self.of_yours(self.backups)
            )
        };
        if self.kept_out > 0 {
            note.push(' ');
            note.push_str(&format!(
                "Turn on Search this backup from anywhere in {} Settings to include {}.",
                if self.kept_out == 1 { "its" } else { "their" },
                if self.searchable == 0 {
                    if self.kept_out == 1 { "it" } else { "them" }
                } else {
                    "the rest"
                }
            ));
        } else if self.searchable > 0 && self.unreadable > 0 {
            note.push(' ');
            note.push_str(&format!(
                "Luna can't read {}, so {} mail isn't searchable.",
                self.plural(self.unreadable, "email backup", "email backups"),
                self.its(self.unreadable)
            ));
        } else if self.attachments_off > 0 {
            note.push(' ');
            note.push_str(&format!(
                "{} {} text in attachments.",
                self.plural(self.attachments_off, "backup", "backups"),
                if self.attachments_off == 1 {
                    "doesn't read"
                } else {
                    "don't read"
                }
            ));
        }
        Some(note)
    }

    /// The level under a passing `meaning_search` row.
    fn meaning_note(&self) -> Option<String> {
        if self.backups == 0 {
            return None;
        }
        let note = if self.searchable == 0 && self.kept_out == 0 {
            format!(
                "Luna can't read {}, so search can't find {} mail by what it's about.",
                self.of_yours(self.backups),
                self.its(self.backups)
            )
        } else if self.searchable == 0 {
            format!(
                "Mail in {} is kept out of search, so search can't find it by what it's about.",
                self.of_yours(self.backups)
            )
        } else if self.kept_out == 0 && self.unreadable == 0 {
            format!("Mail in {} is included too.", self.of_yours(self.backups))
        } else {
            format!(
                "Mail in {} of {} is included.",
                self.searchable,
                self.of_yours(self.backups)
            )
        };
        Some(note)
    }
}

/// Add the mail counts to both search rows, and the mail state to their next
/// level in when the row passes (a warning's own text already fills it).
fn add_mail_indexing(checks: &mut Checks, drives: &[crate::db::DriveRow]) {
    let mail = MailIndexing::read(drives);
    if mail.backups == 0 {
        return;
    }
    let details = json!({
        "backups": mail.backups,
        "searchable": mail.searchable,
        "kept_out": mail.kept_out,
        "attachments_off": mail.attachments_off,
        "unreadable": mail.unreadable,
    });
    for name in ["search_inside", "meaning_search"] {
        let Some(row) = checks.0.get_mut(name) else {
            continue;
        };
        row.details = Some(match row.details.take() {
            Some(Value::Object(mut map)) => {
                map.insert("mail".into(), details.clone());
                Value::Object(map)
            }
            Some(other) => json!({ "mail": details.clone(), "check": other }),
            None => json!({ "mail": details.clone() }),
        });
    }
    if let Some(row) = checks.0.get_mut("search_inside")
        && row.status == PASSED
        && row.more.is_none()
        && let Some(note) = mail.search_note()
    {
        row.more = Some(note);
    }
    if let Some(row) = checks.0.get_mut("meaning_search")
        && row.status == PASSED
        && row.more.is_none()
        && let Some(note) = mail.meaning_note()
    {
        row.more = Some(note);
    }
}

/// Setup checks plus per-drive read/write probes and SMART reads — callers
/// must not hold the DB lock.
pub fn finish_comprehensive(
    preflight: PreflightResponse,
    drives: Vec<crate::db::DriveRow>,
) -> ComprehensiveHealthResponse {
    let mut checks = Checks(preflight.checks);
    add_mail_indexing(&mut checks, &drives);

    for drive in drives {
        if drive.state == "missing" || drive.state == "ejected" {
            continue;
        }
        let label = if drive.label.trim().is_empty() {
            "Drive".into()
        } else {
            drive.label.clone()
        };
        let rw_name = format!("drive_{}_read_write", drive.id);
        let smart_name = format!("drive_{}_smart", drive.id);
        let drive_details = json!({ "drive_id": drive.id, "drive_label": label });

        if drive.state == "readonly" {
            checks
                .add(
                    &rw_name,
                    "drives",
                    FAILED,
                    format!("Luna can't save new files to {label}."),
                    Some(drive_details),
                )
                .more("Luna tried to save a test file there and couldn't. If the drive has a write-lock switch, turn it off.");
        } else if drive.mount_point.is_empty() {
            // No live Luna mount (the drive was pulled out, or an encrypted
            // drive is closed, which is just disconnected).
            checks
                .add(
                    &rw_name,
                    "drives",
                    FAILED,
                    format!("Luna can't open {label}."),
                    Some(drive_details),
                )
                .more("Unplug it and plug it back in.");
        } else if crate::drives::probe_writable(&PathBuf::from(&drive.mount_point)).is_ok() {
            checks.add(
                &rw_name,
                "drives",
                PASSED,
                format!("{label} passed a read-and-write test."),
                Some(drive_details),
            );
        } else {
            checks
                .add(
                    &rw_name,
                    "drives",
                    FAILED,
                    format!("New files may not save to {label}."),
                    Some(drive_details),
                )
                .more("Luna tried to save a test file there and couldn't.");
        }

        if smart::applicable(&drive.device) {
            let health = smart::read(&drive.device);
            if let Some((status, msg, more)) = smart_check(&label, &health) {
                let row = checks.add(
                    &smart_name,
                    "drives",
                    status,
                    msg,
                    Some(json!({
                        "drive_id": drive.id,
                        "drive_label": label,
                        "verdict": health.verdict,
                        "signals": health.signals,
                    })),
                );
                if let Some(more) = more {
                    row.more(more);
                }
            }
        }
    }

    let mut summary = HealthCheckSummary::default();
    for check in checks.0.values() {
        summary.total_checks += 1;
        match check.status.as_str() {
            PASSED => summary.passed += 1,
            WARNING => summary.warnings += 1,
            _ => summary.failed += 1,
        }
    }
    let overall_pass = summary.failed == 0;
    ComprehensiveHealthResponse {
        status: if overall_pass {
            "healthy".into()
        } else {
            "unhealthy".into()
        },
        timestamp: crate::db::now_unix(),
        overall_pass,
        checks: checks.0,
        summary,
    }
}

/// The SMART line for one drive as `(status, message, more)`. It reads only
/// the drive's verdict and top signal, so it agrees with the web. `None` when
/// there is no report or the verdict is unknown.
pub(crate) fn smart_check(
    label: &str,
    h: &smart::DriveHealth,
) -> Option<(&'static str, String, Option<String>)> {
    use crate::drives::smart::{SignalKind, Verdict};
    if !h.available {
        return None;
    }
    let top = h.signals.first();
    let top_kind = top.map(|s| s.kind);
    let top_value = top.and_then(|s| s.value).unwrap_or_default();
    match h.verdict {
        Verdict::Unknown => None,
        Verdict::Ok => {
            // Ok with a signal can only be a warm temperature note.
            let warm = top_kind == Some(SignalKind::Temperature);
            let more = match h.temperature_c {
                Some(t) if warm => Some(format!(
                    "It's {t}°C, close to the {}°C it's made for.",
                    h.temperature_max_c
                )),
                Some(t) => Some(format!("It's {t}°C, which is normal for a hard drive.")),
                None => None,
            };
            Some((
                PASSED,
                format!("{label} reported no hardware problems."),
                more,
            ))
        }
        Verdict::Watch => {
            let msg = match top_kind {
                Some(SignalKind::ErrorLog) => format!(
                    "{label} has logged read or write errors. Keep using it, and make sure it's backed up."
                ),
                Some(SignalKind::SelfTestErrors) => format!(
                    "{label} failed a self-test. Keep using it, and make sure it's backed up."
                ),
                Some(SignalKind::Temperature) => {
                    format!("{label} is running hot ({top_value}°C). Move it somewhere cooler.")
                }
                _ => {
                    format!("{label} is showing wear. Keep using it, and make sure it's backed up.")
                }
            };
            Some((WARNING, msg, None))
        }
        Verdict::Failing => {
            let more = match top_kind {
                Some(SignalKind::SelfCheckFailed) => Some("Its own self-check failed.".into()),
                Some(SignalKind::WornPastLimit) => Some("It's past its maker's wear limit.".into()),
                Some(SignalKind::PendingSectors | SignalKind::UncorrectableSectors) => {
                    Some(format!("It can't read {top_value} spots on its disk."))
                }
                Some(SignalKind::ReallocatedSectors) => {
                    Some(format!("{top_value} spots on its disk have worn out."))
                }
                _ => None,
            };
            Some((
                FAILED,
                format!("{label} is failing. Copy your files to another drive now."),
                more,
            ))
        }
    }
}

/// `durable: false` skips the flush to disk: a read-only, full or missing
/// folder still fails at create or write, without two blocking `fsync`s and
/// an eMMC write on every HDMI console look (D3).
fn path_writable(path: &Path, durable: bool) -> bool {
    let _ = std::fs::create_dir_all(path);
    if durable {
        return crate::drives::probe_writable(path).is_ok();
    }
    let probe = path.join(format!(".luna-write-test.{}.quick", std::process::id()));
    let wrote = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&probe)
        .and_then(|mut f| std::io::Write::write_all(&mut f, b"luna"));
    let _ = std::fs::remove_file(&probe);
    wrote.is_ok()
}

fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// `mount -t ntfs` autoloads `ntfs3` (it registers the `ntfs` alias), so a
/// module on disk counts as well as one already in `/proc/filesystems`.
fn kernel_has_ntfs() -> bool {
    let loaded = std::fs::read_to_string("/proc/filesystems").unwrap_or_default();
    if loaded
        .lines()
        .any(|l| matches!(l.split_whitespace().last(), Some("ntfs3" | "ntfs")))
    {
        return true;
    }
    let Ok(release) = std::fs::read_to_string("/proc/sys/kernel/osrelease") else {
        return false;
    };
    let modules = Path::new("/lib/modules").join(release.trim());
    ["modules.builtin", "modules.dep"].iter().any(|f| {
        std::fs::read_to_string(modules.join(f)).is_ok_and(|s| s.contains("/ntfs3/ntfs3.ko"))
    })
}

#[cfg(target_os = "linux")]
fn kernel_clock_synced() -> Option<bool> {
    // SAFETY: modes = 0 makes adjtimex read-only; it only fills `tx`.
    let mut tx: libc::timex = unsafe { std::mem::zeroed() };
    let state = unsafe { libc::adjtimex(&mut tx) };
    (state >= 0).then_some(state != libc::TIME_ERROR)
}

#[cfg(not(target_os = "linux"))]
fn kernel_clock_synced() -> Option<bool> {
    None
}

/// "a, b, and c" — capitalized as given.
fn join_list(items: &[&str]) -> String {
    match items {
        [] => String::new(),
        [one] => (*one).to_string(),
        [a, b] => format!("{a} and {}", lower_first(b)),
        [rest @ .., last] => {
            let head: Vec<String> = rest
                .iter()
                .enumerate()
                .map(|(i, s)| {
                    if i == 0 {
                        (*s).to_string()
                    } else {
                        lower_first(s)
                    }
                })
                .collect();
            format!("{}, and {}", head.join(", "), lower_first(last))
        }
    }
}

/// "a, b, or c" — for things that can't be done.
fn or_list(items: &[&str]) -> String {
    match items {
        [] => String::new(),
        [one] => (*one).to_string(),
        [a, b] => format!("{a} or {b}"),
        [rest @ .., last] => format!("{}, or {last}", rest.join(", ")),
    }
}

fn upper_first(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) => c.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

fn lower_first(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) => c.to_lowercase().chain(chars).collect(),
        None => String::new(),
    }
}

/// `YYYY-MM-DD` (UTC) for a unix timestamp — civil-from-days, no date crate.
fn ymd(unix: i64) -> String {
    let z = unix.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

fn human_bytes(bytes: u64) -> String {
    const KB: u64 = 1000;
    const MB: u64 = KB * 1000;
    const GB: u64 = MB * 1000;
    if bytes >= GB {
        format!("{:.1} GB", bytes as f64 / GB as f64)
    } else if bytes >= MB {
        format!("{:.0} MB", bytes as f64 / MB as f64)
    } else if bytes >= KB {
        format!("{:.0} KB", bytes as f64 / KB as f64)
    } else {
        format!("{bytes} B")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_PROGRAMS: &[&str] = &[
        "ffmpeg",
        "ffprobe",
        "heif-dec",
        "blkid",
        "mount",
        "umount",
        "smartctl",
        "fstrim",
        "grub-editenv",
        "findfs",
        "lsblk",
        "findmnt",
        "fsck.fat",
        "e2fsck",
        "tune2fs",
        "e2label",
        "blockdev",
        "reboot",
        "pdftotext",
        "pdftoppm",
        "tesseract",
    ];

    fn fake_bin(dir: &Path, names: &[&str]) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        for name in names {
            let p = bin.join(name);
            std::fs::write(&p, "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        bin
    }

    fn install_packs(data_dir: &Path) {
        let office = data_dir.join("eurooffice");
        for rel in OFFICE_SHARED
            .iter()
            .chain(OFFICE_EDITORS.iter().map(|(r, _, _)| r))
        {
            let p = office.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "x").unwrap();
        }
        std::fs::create_dir_all(office.join("fonts")).unwrap();
        let drawio = data_dir.join("drawio");
        std::fs::create_dir_all(&drawio).unwrap();
        std::fs::write(drawio.join("pack.json"), r#"{"pack":"luna-drawio"}"#).unwrap();
        std::fs::write(drawio.join("index.html"), "x").unwrap();
    }

    fn healthy_probes(path_dir: PathBuf) -> Probes {
        Probes {
            clock: ClockReading {
                now_unix: crate::db::now_unix(),
                synced: Some(true),
            },
            network: Some(NetworkStatus {
                ethernet_connected: true,
                wifi_interface: None,
                wifi_connected: false,
                has_default_route: true,
                ipv4: vec!["192.168.1.20".into()],
                interfaces: vec![],
            }),
            connect: None,
            usable_update_keys: 1,
            default_update_keys: true,
            on_luna_os: true,
            path_dirs: vec![path_dir],
            kernel_ntfs: true,
            whiteboard_editor: true,
            whiteboard_fonts: true,
            meaning_search: SmartSearch::On,
            photo_search: SmartSearch::On,
            people_photos: PeopleScan::On,
        }
    }

    fn setup() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        // A factory install records the image hash; most checks assume a box
        // that is up to date. Tests that need it missing remove the file.
        std::fs::write(
            dir.path().join("os-image.sha256"),
            format!("{}\n", "a".repeat(64)),
        )
        .unwrap();
        (dir, conn)
    }

    #[test]
    fn preflight_passes_everything_when_installed() {
        let (dir, conn) = setup();
        install_packs(dir.path());
        let probes = healthy_probes(fake_bin(dir.path(), ALL_PROGRAMS));
        let resp = run_preflight(dir.path(), &conn, &probes);
        assert!(resp.healthy);
        let not_passed: Vec<_> = resp
            .checks
            .iter()
            .filter(|(_, c)| c.status != PASSED)
            .collect();
        assert!(not_passed.is_empty(), "{not_passed:?}");
        assert!(!resp.checks.contains_key("api_server"));
        assert!(!resp.checks.contains_key("database_writable"));
        assert!(!resp.checks.contains_key("connect"), "Connect is opt-in");
    }

    #[test]
    fn missing_add_ons_and_programs_warn_without_blocking_setup() {
        let (dir, conn) = setup();
        let mut probes = healthy_probes(fake_bin(dir.path(), &[]));
        probes.whiteboard_fonts = false;
        probes.kernel_ntfs = false;
        probes.meaning_search = SmartSearch::NotInstalled;
        probes.photo_search = SmartSearch::NotInstalled;
        probes.people_photos = PeopleScan::NotInstalled;
        let resp = run_preflight(dir.path(), &conn, &probes);
        assert!(resp.healthy, "warnings must not block setup");
        for name in [
            "office_pack",
            "diagram_pack",
            "whiteboard",
            "video_tools",
            "heic_tools",
            "drive_tools",
            "ntfs_support",
            "smart_tool",
            "trim_tool",
            "os_update_tools",
            "search_inside",
            "meaning_search",
            "photo_search",
            "people_photos",
        ] {
            assert_eq!(resp.checks[name].status, WARNING, "{name}");
        }
        assert_eq!(
            resp.checks["office_pack"].message,
            "Luna can't open or edit documents, spreadsheets, or presentations."
        );
    }

    #[test]
    fn search_rows_say_what_still_works() {
        let (dir, conn) = setup();
        install_packs(dir.path());
        let mut probes = healthy_probes(fake_bin(dir.path(), &["pdftotext", "pdftoppm"]));
        probes.photo_search = SmartSearch::LowMemory;
        let resp = run_preflight(dir.path(), &conn, &probes);
        let inside = &resp.checks["search_inside"];
        assert_eq!(inside.status, WARNING);
        assert_eq!(
            inside.message,
            "Search can't read text in scans, screenshots, or photos."
        );
        // Too little memory is a choice, not a fault: it doesn't nag.
        let photos = &resp.checks["photo_search"];
        assert_eq!(photos.status, PASSED);
        assert!(photos.more.as_deref().unwrap().contains("1.5 GB"));
        assert_eq!(resp.checks["meaning_search"].status, PASSED);
    }

    #[test]
    fn people_photos_row_reports_each_state() {
        let (dir, conn) = setup();
        install_packs(dir.path());
        let mut probes = healthy_probes(fake_bin(dir.path(), &[]));

        let on = run_preflight(dir.path(), &conn, &probes).checks["people_photos"].clone();
        assert_eq!(on.status, PASSED);
        assert_eq!(on.message, "Luna can find people in photos.");
        assert!(on.more.is_none());
        assert!(on.details.is_none());

        probes.people_photos = PeopleScan::Off;
        let off = run_preflight(dir.path(), &conn, &probes).checks["people_photos"].clone();
        assert_eq!(off.status, PASSED);
        assert_eq!(off.message, "Finding people in photos is off.");
        assert!(
            off.more
                .as_deref()
                .unwrap()
                .contains("Settings -> Security")
        );

        probes.people_photos = PeopleScan::LowMemory;
        let low = run_preflight(dir.path(), &conn, &probes).checks["people_photos"].clone();
        assert_eq!(low.status, PASSED);
        assert!(low.more.as_deref().unwrap().contains("1 GB"));

        probes.people_photos = PeopleScan::NotInstalled;
        let missing = run_preflight(dir.path(), &conn, &probes).checks["people_photos"].clone();
        assert_eq!(missing.status, WARNING);
        assert_eq!(missing.message, "Luna can't find people in photos.");
        assert!(missing.more.as_deref().unwrap().contains("face models"));

        probes.people_photos = PeopleScan::Resting(Some("worker failed".into()));
        let rest = run_preflight(dir.path(), &conn, &probes).checks["people_photos"].clone();
        assert_eq!(rest.status, WARNING);
        assert_eq!(
            rest.message,
            "Finding people in photos is paused after errors."
        );
        assert_eq!(rest.details.unwrap()["last_error"], "worker failed");
        assert!(rest.more.as_deref().unwrap().contains("half an hour"));
    }

    /// A mounted drive with one email backup per `(name, search, ocr)` switch.
    fn add_mail_drive(dir: &Path, conn: &Connection, backups: &[(&str, bool, bool)]) {
        let root = dir.join("mail");
        std::fs::create_dir_all(&root).unwrap();
        let prefix = luna_core::marker::pick_prefix(&root).unwrap();
        drop(
            crate::drives::drive_db::create(
                &root,
                &luna_core::marker::Marker::new("mail1", "Mail"),
                &prefix,
            )
            .unwrap(),
        );
        insert_drive(
            conn,
            "mail1",
            "Mail",
            "ready",
            "ext4",
            "nonexistent_dev",
            root.to_str().unwrap(),
        );
        let drive = crate::drives::drive_db::open(&root).unwrap();
        for (name, search, ocr) in backups {
            let rel = format!("{name}.lunamailbak");
            {
                let mut store = crate::mailbak::store::Store::open(&root.join(&rel)).unwrap();
                store
                    .set_setting("index_search", if *search { "1" } else { "0" })
                    .unwrap();
                store
                    .set_setting("index_ocr", if *ocr { "1" } else { "0" })
                    .unwrap();
            }
            crate::mailbak::registry::register(&drive, &format!("id-{name}"), &rel, "u1").unwrap();
        }
    }

    #[test]
    fn search_rows_report_mail_kept_out_of_search() {
        let (dir, conn) = setup();
        add_mail_drive(
            dir.path(),
            &conn,
            &[("Fastmail", true, true), ("Gmail", false, true)],
        );
        let resp = comprehensive(dir.path(), &conn);
        let inside = &resp.checks["search_inside"];
        assert_eq!(inside.status, PASSED);
        assert_eq!(
            inside.more.as_deref(),
            Some(
                "Mail in 1 of your 2 email backups is searchable. Turn on Search this backup from anywhere in its Settings to include the rest."
            )
        );
        assert_eq!(inside.details.as_ref().unwrap()["mail"]["backups"], 2);
        assert_eq!(inside.details.as_ref().unwrap()["mail"]["kept_out"], 1);
        assert_eq!(
            resp.checks["meaning_search"].more.as_deref(),
            Some("Mail in 1 of your 2 email backups is included.")
        );
    }

    #[test]
    fn search_rows_say_mail_is_included() {
        let (dir, conn) = setup();
        add_mail_drive(
            dir.path(),
            &conn,
            &[("Fastmail", true, false), ("Gmail", true, true)],
        );
        let resp = comprehensive(dir.path(), &conn);
        assert_eq!(
            resp.checks["search_inside"].more.as_deref(),
            Some(
                "Mail in your 2 email backups is searchable too. 1 backup doesn't read text in attachments."
            )
        );
        assert_eq!(
            resp.checks["meaning_search"].more.as_deref(),
            Some("Mail in your 2 email backups is included too.")
        );
    }

    #[test]
    fn search_rows_say_when_a_backup_cannot_be_read() {
        let (dir, conn) = setup();
        add_mail_drive(dir.path(), &conn, &[]);
        let root = dir.path().join("mail");
        std::fs::write(root.join("Broken.lunamailbak"), b"not a database").unwrap();
        let drive = crate::drives::drive_db::open(&root).unwrap();
        crate::mailbak::registry::register(&drive, "broken", "Broken.lunamailbak", "u1").unwrap();
        let resp = comprehensive(dir.path(), &conn);
        assert_eq!(
            resp.checks["search_inside"].more.as_deref(),
            Some("Luna can't read your email backup, so its mail isn't searchable.")
        );
        assert_eq!(
            resp.checks["meaning_search"].more.as_deref(),
            Some(
                "Luna can't read your email backup, so search can't find its mail by what it's about."
            )
        );
    }

    #[test]
    fn search_rows_stay_plain_without_email_backups() {
        let (dir, conn) = setup();
        let resp = comprehensive(dir.path(), &conn);
        assert!(resp.checks["search_inside"].more.is_none());
        assert!(resp.checks["meaning_search"].more.is_none());
        assert!(resp.checks["search_inside"].details.is_none());
    }

    #[test]
    fn office_pack_names_only_the_broken_editor() {
        let (dir, conn) = setup();
        install_packs(dir.path());
        std::fs::remove_file(dir.path().join("eurooffice/sdkjs/cell/sdk-all-min.js")).unwrap();
        let probes = healthy_probes(fake_bin(dir.path(), ALL_PROGRAMS));
        let office = |probes: &Probes| {
            run_preflight(dir.path(), &conn, probes)
                .checks
                .remove("office_pack")
                .unwrap()
        };
        let row = office(&probes);
        assert_eq!(row.message, "Luna can't open or edit spreadsheets.");
        let more = row.more.unwrap();
        assert!(more.contains(".xlsx and .ods"), "{more}");
        assert!(
            more.contains("Documents and presentations still open"),
            "{more}"
        );

        std::fs::remove_file(dir.path().join("eurooffice/sdkjs/slide/sdk-all-min.js")).unwrap();
        assert_eq!(
            office(&probes).message,
            "Luna can't open or edit spreadsheets or presentations."
        );

        std::fs::remove_file(dir.path().join("eurooffice/x2t/x2t.wasm")).unwrap();
        assert_eq!(
            office(&probes).message,
            "Luna can't open or edit documents, spreadsheets, or presentations.",
            "shared piece breaks all three"
        );
    }

    #[test]
    fn video_message_names_the_missing_half() {
        let (dir, conn) = setup();
        let probes = healthy_probes(fake_bin(dir.path(), &["ffmpeg"]));
        let check = &run_preflight(dir.path(), &conn, &probes).checks["video_tools"];
        assert_eq!(check.status, WARNING);
        assert!(
            check
                .message
                .starts_with("Photos can't show how long videos are.")
        );
    }

    #[test]
    fn whiteboard_without_editor_says_files_cant_open() {
        let (dir, conn) = setup();
        let mut probes = healthy_probes(fake_bin(dir.path(), ALL_PROGRAMS));
        probes.whiteboard_editor = false;
        let check = &run_preflight(dir.path(), &conn, &probes).checks["whiteboard"];
        assert_eq!(check.status, WARNING);
        assert_eq!(check.message, "Luna can't open or edit whiteboards.");

        probes.whiteboard_editor = true;
        probes.whiteboard_fonts = false;
        let check = &run_preflight(dir.path(), &conn, &probes).checks["whiteboard"];
        assert_eq!(check.status, WARNING);
        assert!(check.message.contains("plain font"));
    }

    #[test]
    fn ntfs_follows_the_kernel_driver() {
        let (dir, conn) = setup();
        let mut probes = healthy_probes(fake_bin(dir.path(), ALL_PROGRAMS));
        let check = &run_preflight(dir.path(), &conn, &probes).checks["ntfs_support"];
        assert_eq!(check.status, PASSED);

        probes.kernel_ntfs = false;
        let check = &run_preflight(dir.path(), &conn, &probes).checks["ntfs_support"];
        assert_eq!(check.status, WARNING);
        assert!(check.more.as_deref().unwrap().contains("exFAT"));
    }

    #[test]
    fn surface_messages_are_one_sentence() {
        let (dir, conn) = setup();
        let mut probes = healthy_probes(fake_bin(dir.path(), &[]));
        probes.kernel_ntfs = false;
        probes.whiteboard_editor = false;
        probes.usable_update_keys = 0;
        probes.network.as_mut().unwrap().has_default_route = false;
        for (name, check) in run_preflight(dir.path(), &conn, &probes).checks {
            assert!(
                !check.message.trim_end_matches('.').contains(". "),
                "{name}: {}",
                check.message
            );
            if check.status != PASSED {
                assert!(check.more.is_some(), "{name} has nothing one step in");
            }
        }
    }

    #[test]
    fn os_update_tools_only_checked_on_luna_os() {
        let (dir, conn) = setup();
        let mut probes = healthy_probes(fake_bin(dir.path(), &[]));
        probes.on_luna_os = false;
        let resp = run_preflight(dir.path(), &conn, &probes);
        assert!(!resp.checks.contains_key("os_update_tools"));
        assert!(!resp.checks.contains_key("os_update_record"));
    }

    #[test]
    fn a_missing_or_malformed_os_image_hash_is_a_warning() {
        let (dir, conn) = setup();
        let probes = healthy_probes(fake_bin(dir.path(), ALL_PROGRAMS));
        let resp = run_preflight(dir.path(), &conn, &probes);
        assert!(
            !resp.checks.contains_key("os_update_record"),
            "a recorded hash is not a row of its own"
        );
        std::fs::write(dir.path().join("os-image.sha256"), "not a hash\n").unwrap();
        let resp = run_preflight(dir.path(), &conn, &probes);
        let check = &resp.checks["os_update_record"];
        assert_eq!(check.status, WARNING);
        assert!(check.message.contains("may not install"));
        assert!(check.more.is_some());
    }

    #[test]
    fn unusable_update_keys_warn() {
        let (dir, conn) = setup();
        let mut probes = healthy_probes(fake_bin(dir.path(), ALL_PROGRAMS));
        probes.usable_update_keys = 0;
        let check = &run_preflight(dir.path(), &conn, &probes).checks["update_signing"];
        assert_eq!(check.status, WARNING);
    }

    #[test]
    fn non_default_update_keys_warn() {
        let (dir, conn) = setup();
        let mut probes = healthy_probes(fake_bin(dir.path(), ALL_PROGRAMS));
        probes.default_update_keys = false;
        let check = &run_preflight(dir.path(), &conn, &probes).checks["update_source"];
        assert_eq!(check.status, WARNING);
        assert!(check.more.is_some());
    }

    #[test]
    fn clock_before_build_fails_and_unsynced_warns() {
        let clock = |now_unix, synced| {
            let mut checks = Checks::default();
            add_clock_check(
                &mut checks,
                ClockReading { now_unix, synced },
                1_700_000_000,
            );
            checks.0.remove("clock").unwrap()
        };
        let row = clock(0, Some(true));
        assert_eq!(row.status, FAILED);
        assert!(row.message.contains("1970-01-01"), "{}", row.message);
        assert!(row.more.is_some());

        assert_eq!(clock(1_700_000_000, Some(false)).status, WARNING);
        assert_eq!(
            clock(1_700_000_000 - 3600, None).status,
            PASSED,
            "an hour of build-host skew is fine"
        );
    }

    #[test]
    fn network_without_route_warns() {
        let (dir, conn) = setup();
        let mut probes = healthy_probes(fake_bin(dir.path(), ALL_PROGRAMS));
        probes.network.as_mut().unwrap().has_default_route = false;
        let check = &run_preflight(dir.path(), &conn, &probes).checks["network"];
        assert_eq!(check.status, WARNING);
        assert!(check.message.contains("can't reach the internet"));
    }

    #[test]
    fn connect_problems_say_what_stops_working() {
        let (dir, conn) = setup();
        let mut probes = healthy_probes(fake_bin(dir.path(), ALL_PROGRAMS));
        let svc = crate::net::connect::ConnectService::new(dir.path(), None);
        let mut status = svc.status();
        status.connect_active = true;
        status.hostname = Some("max.luna.servers.libreloom.org".into());
        status.tunnel_error = Some("Luna could not start remote access.".into());
        probes.connect = Some(status);
        let resp = run_preflight(dir.path(), &conn, &probes);
        assert_eq!(resp.checks["connect"].status, PASSED);
        let remote = &resp.checks["remote_access"];
        assert_eq!(remote.status, WARNING);
        assert!(
            remote
                .message
                .contains("at max.luna.servers.libreloom.org from outside")
        );
    }

    #[test]
    fn damaged_database_fails() {
        let (dir, conn) = setup();
        conn.execute_batch("DROP TABLE meta").unwrap();
        let resp = run_core(dir.path(), &conn, ClockReading::live(), false);
        assert!(!resp.healthy);
        assert_eq!(resp.checks["database"].status, FAILED);
    }

    #[test]
    fn quick_write_test_fails_on_a_read_only_folder_and_leaves_nothing() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        assert!(path_writable(dir.path(), false));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o555)).unwrap();
        // Root ignores folder permissions; the check is only meaningful as a user.
        if unsafe { libc::geteuid() } != 0 {
            assert!(!path_writable(dir.path(), false));
        }
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn ymd_formats_known_dates() {
        assert_eq!(ymd(0), "1970-01-01");
        assert_eq!(ymd(951_782_400), "2000-02-29");
        assert_eq!(ymd(1_790_467_200), "2026-09-27");
    }

    #[test]
    fn join_list_reads_naturally() {
        assert_eq!(join_list(&["Docs"]), "Docs");
        assert_eq!(join_list(&["Docs", "Sheets"]), "Docs and sheets");
        assert_eq!(
            join_list(&["Docs", "Sheets", "Slides"]),
            "Docs, sheets, and slides"
        );
    }

    fn insert_drive(
        conn: &Connection,
        id: &str,
        label: &str,
        state: &str,
        fs: &str,
        dev: &str,
        mount: &str,
    ) {
        let now = crate::db::now_unix();
        conn.execute(
            "INSERT INTO drives (id, label, state, fs_type, device, mount_point, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![id, label, state, fs, dev, mount, now, now],
        )
        .unwrap();
    }

    fn comprehensive(dir: &Path, conn: &Connection) -> ComprehensiveHealthResponse {
        let probes = healthy_probes(fake_bin(dir, ALL_PROGRAMS));
        install_packs(dir);
        let preflight = run_preflight(dir, conn, &probes);
        finish_comprehensive(preflight, crate::db::list_drives(conn).unwrap())
    }

    #[test]
    fn comprehensive_skips_smart_for_non_hdd() {
        let (dir, conn) = setup();
        insert_drive(
            &conn,
            "usb1",
            "General UDisk",
            "mounted",
            "vfat",
            "nvme0n1",
            "/mnt/usb",
        );
        let resp = comprehensive(dir.path(), &conn);
        assert!(
            !resp.checks.contains_key("drive_usb1_smart"),
            "USB/flash drives must not get a SMART row"
        );
    }

    #[test]
    fn comprehensive_marks_readonly_drive_failed() {
        let (dir, conn) = setup();
        insert_drive(&conn, "d1", "Photos", "readonly", "ext4", "sda1", "");
        let resp = comprehensive(dir.path(), &conn);
        assert!(!resp.overall_pass);
        let check = &resp.checks["drive_d1_read_write"];
        assert_eq!(check.status, FAILED);
        assert_eq!(check.message, "Luna can't save new files to Photos.");
        assert_eq!(
            check.more.as_deref(),
            Some(
                "Luna tried to save a test file there and couldn't. If the drive has a write-lock switch, turn it off."
            )
        );
    }

    #[test]
    fn comprehensive_unopened_drive_says_cant_open() {
        let (dir, conn) = setup();
        insert_drive(&conn, "d1", "Photos", "as_is", "ext4", "sda1", "");
        let resp = comprehensive(dir.path(), &conn);
        let check = &resp.checks["drive_d1_read_write"];
        assert_eq!(check.status, FAILED);
        assert_eq!(check.message, "Luna can't open Photos.");
        assert_eq!(
            check.more.as_deref(),
            Some("Unplug it and plug it back in.")
        );
    }

    fn judged(change: impl FnOnce(&mut smart::DriveHealth)) -> smart::DriveHealth {
        let mut h = smart::empty(None);
        h.available = true;
        h.overall = "passed".into();
        change(&mut h);
        smart::judge(&mut h);
        h
    }

    #[test]
    fn smart_check_maps_verdicts() {
        let ok = judged(|h| h.temperature_c = Some(34));
        assert_eq!(
            smart_check("Photos", &ok),
            Some((
                PASSED,
                "Photos reported no hardware problems.".to_string(),
                Some("It's 34°C, which is normal for a hard drive.".to_string()),
            ))
        );

        let watch = judged(|h| h.reallocated_sectors = Some(4));
        let (status, msg, more) = smart_check("Photos", &watch).unwrap();
        assert_eq!(status, WARNING);
        assert_eq!(
            msg,
            "Photos is showing wear. Keep using it, and make sure it's backed up."
        );
        assert!(more.is_none());

        let failing = judged(|h| h.reallocated_sectors = Some(120));
        let (status, msg, more) = smart_check("Photos", &failing).unwrap();
        assert_eq!(status, FAILED);
        assert_eq!(
            msg,
            "Photos is failing. Copy your files to another drive now."
        );
        assert_eq!(
            more.as_deref(),
            Some("120 spots on its disk have worn out.")
        );

        let unknown = judged(|h| h.overall = "unknown".into());
        assert!(smart_check("Photos", &unknown).is_none());
        let mut unavailable = smart::empty(Some("no_report"));
        smart::judge(&mut unavailable);
        assert!(smart_check("Photos", &unavailable).is_none());
    }

    #[test]
    fn comprehensive_counts_warnings_separately() {
        let (dir, conn) = setup();
        let mut probes = healthy_probes(fake_bin(dir.path(), ALL_PROGRAMS));
        probes.whiteboard_fonts = false;
        install_packs(dir.path());
        let resp = finish_comprehensive(run_preflight(dir.path(), &conn, &probes), vec![]);
        assert!(resp.overall_pass, "a warning is not a failure");
        assert_eq!(resp.summary.warnings, 1);
        assert_eq!(resp.summary.failed, 0);
        assert_eq!(
            resp.summary.passed + resp.summary.warnings,
            resp.summary.total_checks
        );
    }

    #[test]
    fn comprehensive_omits_smart_check_when_unavailable() {
        let (dir, conn) = setup();
        let mount = dir.path().to_str().unwrap().to_string();
        insert_drive(
            &conn,
            "d1",
            "UDisk",
            "ready",
            "vfat",
            "nonexistent_dev",
            &mount,
        );
        let resp = comprehensive(dir.path(), &conn);
        assert!(!resp.checks.contains_key("drive_d1_smart"));
    }

    fn add_drive_backup(
        conn: &Connection,
        id: &str,
        source_drive: &str,
        source_path: &str,
        target_drive: &str,
        created_at: i64,
    ) {
        crate::db::insert_protection(
            conn,
            &crate::db::NewProtection {
                id,
                kind: crate::db::PROTECTION_DRIVE,
                source_drive,
                source_path,
                target_drive,
                private_owner: "",
                created_by: "",
                created_at,
            },
        )
        .unwrap();
    }

    #[test]
    fn drive_backups_warn_in_one_sentence() {
        let (_dir, conn) = setup();
        insert_drive(&conn, "a", "Main", "ready", "ext4", "sda", "/mnt/a");
        insert_drive(&conn, "b", "Backup B", "ready", "ext4", "sdb", "/mnt/b");
        let now = 10_000_000;
        let old = now - 3 * 86_400;
        add_drive_backup(&conn, "p1", "a", "/family", "b", old);
        add_drive_backup(&conn, "p2", "a", "/work", "b", old);
        add_drive_backup(&conn, "p3", "a", "/music", "b", old);
        add_drive_backup(&conn, "p4", "a", "/photos", "b", old);
        add_drive_backup(&conn, "p5", "a", "/docs", "gone", now - 300);
        add_drive_backup(&conn, "p6", "a", "/new", "b", now - 60);
        crate::db::record_protection_error(
            &conn,
            "p1",
            "Luna can't find the drive Backup B, so family wasn't backed up.",
            true,
            now - 60,
        )
        .unwrap();
        crate::db::record_protection_ok(&conn, "p2", now - 2 * 86_400, "").unwrap();
        crate::db::record_protection_ok(&conn, "p3", now - 600, "").unwrap();
        crate::db::set_protection_notes(&conn, "p3", "Luna skipped one file.").unwrap();
        crate::db::record_protection_ok(&conn, "p5", now - 300, "").unwrap();
        conn.execute(
            "UPDATE protections SET state = 'stopped', stop_reason = 'Luna stopped this backup.'
             WHERE id = 'p4'",
            [],
        )
        .unwrap();

        let checks = backup_checks(&conn, now, None);
        let failing = &checks["drive_backup_p1"];
        assert_eq!(failing.status, WARNING);
        assert_eq!(failing.category, "backups");
        assert_eq!(
            failing.message,
            "The backup of family on Backup B is out of date."
        );
        assert_eq!(
            failing.more.as_deref(),
            Some(
                "Luna can't find the drive Backup B, so family wasn't backed up. Last good copy: never."
            )
        );
        assert_eq!(
            checks["drive_backup_p2"].status, WARNING,
            "stale after a day"
        );
        assert_eq!(
            checks["drive_backup_p2"].message,
            "work hasn't been backed up to Backup B in over a day."
        );
        let done = &checks["drive_backup_p3"];
        assert_eq!(done.status, PASSED);
        assert_eq!(
            done.message,
            "music was backed up to Backup B 10 minutes ago."
        );
        assert_eq!(
            done.details.as_ref().unwrap()["notes"],
            "Luna skipped one file."
        );
        assert_eq!(
            checks["drive_backup_p4"].message,
            "photos's backup is stopped: Luna stopped this backup."
        );
        assert_eq!(checks["drive_backup_p4"].status, PASSED);
        assert_eq!(
            checks["drive_backup_p5"].message,
            "docs was backed up to a drive that's not connected 5 minutes ago."
        );
        assert_eq!(
            checks["drive_backup_p6"].message,
            "Luna will back up new to Backup B soon."
        );
        for (name, check) in &checks {
            assert!(
                !check.message.trim_end_matches('.').contains(". "),
                "{name}: {}",
                check.message
            );
            if check.status != PASSED {
                assert!(check.more.is_some(), "{name} has nothing one step in");
            }
        }
    }

    fn add_private_row(
        conn: &Connection,
        id: &str,
        kind: &str,
        owner: &str,
        source_path: &str,
        target_drive: &str,
        created_at: i64,
    ) {
        crate::db::insert_protection(
            conn,
            &crate::db::NewProtection {
                id,
                kind,
                source_drive: "a",
                source_path,
                target_drive,
                private_owner: owner,
                created_by: owner,
                created_at,
            },
        )
        .unwrap();
    }

    #[test]
    fn private_rows_are_not_named() {
        let (_dir, conn) = setup();
        insert_drive(&conn, "a", "Main", "ready", "ext4", "sda", "/mnt/a");
        insert_drive(&conn, "b", "Backup B", "ready", "ext4", "sdb", "/mnt/b");
        crate::db::insert_user(&conn, "u1", "max", "Max", "hash", "member").unwrap();
        let now = 10_000_000;
        add_private_row(
            &conn,
            "p1",
            crate::db::PROTECTION_DRIVE,
            "u1",
            "/Diary",
            "b",
            now - 3 * 86_400,
        );
        add_private_row(
            &conn,
            "c1",
            crate::db::PROTECTION_OFFSITE,
            "u1",
            "/Diary",
            "",
            now - 3 * 86_400,
        );
        // An offsite row whose access list names the owner with no phrase: still not named.
        conn.execute(
            "UPDATE protections SET access_json = '{\"users\":[\"u1\"]}' WHERE id = 'c1'",
            [],
        )
        .unwrap();

        let checks = backup_checks(&conn, now, None);
        assert!(!checks.contains_key("drive_backup_p1"));
        assert!(!checks.contains_key("offsite_backup_c1"));
        assert!(!checks.keys().any(|k| k.starts_with("offsite_phrase_")));
        let owner_checks: Vec<_> = checks
            .keys()
            .filter(|k| k.starts_with("private_backups_"))
            .collect();
        assert_eq!(owner_checks, vec!["private_backups_u1"]);
        for (name, check) in &checks {
            assert!(
                !check.message.contains("Diary"),
                "{name}: {}",
                check.message
            );
            if let Some(more) = &check.more {
                assert!(!more.contains("Diary"), "{name}: {more}");
            }
            if let Some(details) = &check.details {
                assert!(!details.to_string().contains("Diary"), "{name}: {details}");
            }
        }
    }

    #[test]
    fn private_problem_counts_without_naming() {
        let (_dir, conn) = setup();
        insert_drive(&conn, "a", "Main", "ready", "ext4", "sda", "/mnt/a");
        insert_drive(&conn, "b", "Backup B", "ready", "ext4", "sdb", "/mnt/b");
        crate::db::insert_user(&conn, "u1", "max", "Max", "hash", "member").unwrap();
        let now = 10_000_000;
        add_private_row(
            &conn,
            "p1",
            crate::db::PROTECTION_DRIVE,
            "u1",
            "/Diary",
            "b",
            now - 3 * 86_400,
        );
        add_private_row(
            &conn,
            "p2",
            crate::db::PROTECTION_DRIVE,
            "u1",
            "/Notes",
            "b",
            now - 60,
        );
        crate::db::record_protection_error(
            &conn,
            "p1",
            "Luna can't find the drive Backup B, so Diary wasn't backed up.",
            true,
            now - 60,
        )
        .unwrap();

        let checks = backup_checks(&conn, now, None);
        let owner = &checks["private_backups_u1"];
        assert_eq!(owner.status, WARNING);
        assert_eq!(owner.category, "backups");
        assert_eq!(owner.message, "1 of Max's private items needs a look.");
        assert_eq!(
            owner.more.as_deref(),
            Some("Only Max can see which and why.")
        );
        assert_eq!(owner.details.as_ref().unwrap()["needs_look"], 1);
        assert_eq!(owner.details.as_ref().unwrap()["backups"], 2);
        assert!(!owner.message.contains("Diary"));
    }

    #[test]
    fn offsite_backup_row_follows_its_record() {
        let (_dir, conn) = setup();
        let now = 10_000_000;
        crate::db::insert_protection(
            &conn,
            &crate::db::NewProtection {
                id: "c1",
                kind: crate::db::PROTECTION_OFFSITE,
                source_drive: "a",
                source_path: "/family",
                target_drive: "",
                private_owner: "",
                created_by: "",
                created_at: now,
            },
        )
        .unwrap();
        let key = "offsite_backup_c1";
        let fresh = &backup_checks(&conn, now, None)[key];
        assert_eq!(fresh.status, PASSED, "nothing run yet is not a failure");
        assert_eq!(fresh.message, "Luna will back up family offsite soon.");

        conn.execute(
            "UPDATE protections SET created_at = ?1 WHERE id = 'c1'",
            [now - 3 * 86_400],
        )
        .unwrap();
        let stale = &backup_checks(&conn, now, None)[key];
        assert_eq!(stale.status, WARNING);
        assert_eq!(
            stale.message,
            "Offsite backup of family hasn't run in 2 days."
        );

        conn.execute(
            "UPDATE protections SET state = 'stopped', stop_reason = 'Luna stopped this backup.'
             WHERE id = 'c1'",
            [],
        )
        .unwrap();
        let stopped = &backup_checks(&conn, now, None)[key];
        assert_eq!(stopped.status, PASSED);
        assert_eq!(
            stopped.message,
            "family's offsite backup is stopped: Luna stopped this backup."
        );
    }
}

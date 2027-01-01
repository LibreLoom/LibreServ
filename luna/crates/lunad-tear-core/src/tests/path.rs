//! Tear host test for luna-core: safe path resolution, `.luna` marker
//! lifecycle, drive states and the read-only top-level scan.

use std::fs;
use std::path::PathBuf;

use luna_core::drive::DRIVE_STATES;
use luna_core::marker::{Marker, pick_prefix, read_marker, remove_marker, write_marker};
use luna_core::path::{
    PathError, resolve_child, resolve_child_nofollow, resolve_for_create_nofollow,
};
use luna_core::scan::{TopLevelSummary, is_hidden_name, scan_top_level};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tear_host::{Choice, Failure, GenDesc, Host, HostCtx, Hosts, Sent, Test, TestInfo, World, g};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PathAction {
    CreateDir { name: String },
    CreateFile { name: String, content: String },
    WriteMarker { id: String, label: String },
    ReadMarker,
    RemoveMarker { id: String },
    Resolve { rel: String },
    ResolveNofollow { rel: String },
    ResolveCreate { rel: String },
    PlantSymlink { name: String },
    Scan,
    DriveState { index: u64 },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct PathReply {
    ok: bool,
    error: Option<String>,
    marker: Option<Marker>,
    removed: Option<bool>,
    scan: Option<Value>,
    path: Option<String>,
    inside: Option<bool>,
    drive_state: Option<String>,
    drive_roundtrip: Option<bool>,
}

impl PathReply {
    fn result(ok: bool, error: Option<String>) -> Self {
        Self {
            ok,
            error,
            marker: None,
            removed: None,
            scan: None,
            path: None,
            inside: None,
            drive_state: None,
            drive_roundtrip: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct PathSnap {
    marker: Option<Marker>,
    scan: Value,
    root_is_dir: bool,
    drive_state: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PathState {
    expected_marker: Option<Marker>,
    last_drive_state: Option<String>,
    scans: u64,
    resolves: u64,
    escaped: bool,
}

fn path_error_name(err: &PathError) -> &'static str {
    match err {
        PathError::Absolute => "absolute",
        PathError::Escape => "escape",
        PathError::NotFound(_) => "not-found",
        PathError::Io(_) => "io",
    }
}

fn marker_error_name(err: &luna_core::marker::MarkerError) -> &'static str {
    use luna_core::marker::MarkerError;
    match err {
        MarkerError::NotADirectory => "not-a-directory",
        MarkerError::Read(_) => "read",
        MarkerError::Parse(_) => "parse",
        MarkerError::Write(_) => "write",
        MarkerError::Db(_) => "db",
    }
}

fn scan_json(summary: &TopLevelSummary) -> Value {
    json!({
        "folders": summary.folders,
        "files": summary.files,
        "unreadable": summary.unreadable,
        "entries": summary
            .entries
            .iter()
            .map(|entry| json!({ "name": entry.name, "kind": entry.kind }))
            .collect::<Vec<_>>(),
    })
}

struct PathApp {
    _root: tempfile::TempDir,
    drive: PathBuf,
    outside: PathBuf,
    prefix: String,
    last_drive_state: Option<luna_core::DriveState>,
}

impl PathApp {
    fn open() -> Result<Self, Failure> {
        let root = tempfile::tempdir()
            .map_err(|e| Failure::assert("open", format!("tempdir failed: {e}")))?;
        let drive = root.path().join("drive");
        let outside = root.path().join("outside");
        fs::create_dir_all(drive.join("sub"))
            .map_err(|e| Failure::assert("open", format!("drive setup failed: {e}")))?;
        fs::create_dir_all(drive.join("lost+found"))
            .map_err(|e| Failure::assert("open", format!("drive setup failed: {e}")))?;
        fs::create_dir_all(&outside)
            .map_err(|e| Failure::assert("open", format!("outside setup failed: {e}")))?;
        fs::write(drive.join("a.txt"), b"alpha")
            .map_err(|e| Failure::assert("open", format!("seed file failed: {e}")))?;
        fs::write(drive.join("sub/a.txt"), b"beta")
            .map_err(|e| Failure::assert("open", format!("seed file failed: {e}")))?;
        fs::write(drive.join(".secret"), b"hidden")
            .map_err(|e| Failure::assert("open", format!("seed hidden failed: {e}")))?;
        fs::write(outside.join("secret.txt"), b"outside")
            .map_err(|e| Failure::assert("open", format!("outside file failed: {e}")))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(&outside, drive.join("escape"))
                .map_err(|e| Failure::assert("open", format!("escape link failed: {e}")))?;
            symlink(drive.join("sub"), drive.join("link"))
                .map_err(|e| Failure::assert("open", format!("inside link failed: {e}")))?;
        }
        let prefix = pick_prefix(&drive)
            .map_err(|e| Failure::assert("open", format!("pick_prefix failed: {e:?}")))?;
        Ok(Self {
            _root: root,
            drive,
            outside,
            prefix,
            last_drive_state: None,
        })
    }

    fn marker(&self) -> Option<Marker> {
        read_marker(&self.drive).ok().flatten()
    }

    fn scan(&self) -> Value {
        scan_json(&scan_top_level(&self.drive))
    }

    fn act(&mut self, action: PathAction) -> PathReply {
        match action {
            PathAction::CreateDir { name } => {
                let result = resolve_for_create_nofollow(&self.drive, &name).and_then(|path| {
                    fs::create_dir_all(&path).map_err(PathError::Io)?;
                    Ok(())
                });
                match result {
                    Ok(()) => PathReply::result(true, None),
                    Err(err) => PathReply::result(false, Some(path_error_name(&err).to_owned())),
                }
            }
            PathAction::CreateFile { name, content } => {
                let result = resolve_for_create_nofollow(&self.drive, &name).and_then(|path| {
                    fs::write(&path, content.as_bytes()).map_err(PathError::Io)?;
                    Ok(())
                });
                match result {
                    Ok(()) => PathReply::result(true, None),
                    Err(err) => PathReply::result(false, Some(path_error_name(&err).to_owned())),
                }
            }
            PathAction::WriteMarker { id, label } => {
                let marker = Marker::new(id, label);
                match write_marker(&self.drive, &marker, &self.prefix) {
                    Ok(()) => {
                        let mut reply = PathReply::result(true, None);
                        reply.marker = self.marker();
                        reply
                    }
                    Err(err) => PathReply::result(false, Some(marker_error_name(&err).to_owned())),
                }
            }
            PathAction::ReadMarker => {
                let mut reply = PathReply::result(true, None);
                reply.marker = self.marker();
                reply
            }
            PathAction::RemoveMarker { id } => match remove_marker(&self.drive, &id) {
                Ok(removed) => {
                    let mut reply = PathReply::result(true, None);
                    reply.removed = Some(removed);
                    reply.marker = self.marker();
                    reply
                }
                Err(err) => PathReply::result(false, Some(marker_error_name(&err).to_owned())),
            },
            PathAction::Resolve { rel } => {
                let canonical_root = match self.drive.canonicalize() {
                    Ok(root) => root,
                    Err(err) => return PathReply::result(false, Some(format!("root-io:{err}"))),
                };
                match resolve_child(&self.drive, &rel) {
                    Ok(path) => {
                        let inside = path.starts_with(&canonical_root);
                        let rel_path = path
                            .strip_prefix(&canonical_root)
                            .map(|p| p.to_string_lossy().replace('\\', "/"));
                        let mut reply = PathReply::result(true, None);
                        reply.path = rel_path.ok();
                        reply.inside = Some(inside);
                        reply
                    }
                    Err(err) => PathReply::result(false, Some(path_error_name(&err).to_owned())),
                }
            }
            PathAction::ResolveNofollow { rel } => {
                let canonical_root = match self.drive.canonicalize() {
                    Ok(root) => root,
                    Err(err) => return PathReply::result(false, Some(format!("root-io:{err}"))),
                };
                match resolve_child_nofollow(&self.drive, &rel) {
                    Ok(path) => {
                        let inside = path.starts_with(&canonical_root);
                        let rel_path = path
                            .strip_prefix(&canonical_root)
                            .map(|p| p.to_string_lossy().replace('\\', "/"));
                        let mut reply = PathReply::result(true, None);
                        reply.path = rel_path.ok();
                        reply.inside = Some(inside);
                        reply
                    }
                    Err(err) => PathReply::result(false, Some(path_error_name(&err).to_owned())),
                }
            }
            PathAction::ResolveCreate { rel } => {
                let canonical_root = match self.drive.canonicalize() {
                    Ok(root) => root,
                    Err(err) => return PathReply::result(false, Some(format!("root-io:{err}"))),
                };
                match resolve_for_create_nofollow(&self.drive, &rel) {
                    Ok(path) => {
                        let inside = path.starts_with(&canonical_root);
                        let rel_path = path
                            .strip_prefix(&canonical_root)
                            .map(|p| p.to_string_lossy().replace('\\', "/"));
                        let mut reply = PathReply::result(true, None);
                        reply.path = rel_path.ok();
                        reply.inside = Some(inside);
                        reply
                    }
                    Err(err) => PathReply::result(false, Some(path_error_name(&err).to_owned())),
                }
            }
            PathAction::PlantSymlink { name } => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::symlink;
                    let path = self.drive.join(&name);
                    if fs::symlink_metadata(&path).is_ok() {
                        let _ = fs::remove_file(&path);
                    }
                    match symlink(&self.outside, &path) {
                        Ok(()) => PathReply::result(true, None),
                        Err(err) => PathReply::result(false, Some(format!("io:{err}"))),
                    }
                }
                #[cfg(not(unix))]
                {
                    let _ = name;
                    PathReply::result(true, None)
                }
            }
            PathAction::Scan => {
                let mut reply = PathReply::result(true, None);
                reply.scan = Some(self.scan());
                reply
            }
            PathAction::DriveState { index } => {
                let state = DRIVE_STATES[index as usize % DRIVE_STATES.len()];
                let encoded = match serde_json::to_value(state) {
                    Ok(value) => value,
                    Err(err) => return PathReply::result(false, Some(format!("serde:{err}"))),
                };
                let decoded: Result<luna_core::DriveState, _> = serde_json::from_value(encoded);
                let roundtrip = decoded.as_ref().is_ok_and(|back| *back == state);
                self.last_drive_state = Some(state);
                let mut reply = PathReply::result(roundtrip, None);
                reply.drive_state = Some(state.as_str().to_owned());
                reply.drive_roundtrip = Some(roundtrip);
                reply
            }
        }
    }
}

struct PathHost;

impl Host for PathHost {
    type App = PathApp;
    type Action = PathAction;
    type Reply = PathReply;
    type Snap = PathSnap;

    fn open(&self, _ctx: &HostCtx) -> Result<Self::App, Failure> {
        PathApp::open()
    }

    fn act(
        &self,
        app: &mut Self::App,
        action: Self::Action,
        _ctx: &HostCtx,
    ) -> Result<Self::Reply, Failure> {
        Ok(app.act(action))
    }

    fn observe(&self, app: &Self::App, _ctx: &HostCtx) -> Option<Self::Snap> {
        Some(PathSnap {
            marker: app.marker(),
            scan: app.scan(),
            root_is_dir: app.drive.is_dir(),
            drive_state: app.last_drive_state.map(|s| s.as_str().to_owned()),
        })
    }
}

fn rel_is_traversal(rel: &str) -> bool {
    rel.starts_with('/') || rel.contains("..") || rel.contains('\0') || rel.contains('\\')
}

fn rel_is_escape(rel: &str) -> bool {
    rel_is_traversal(rel)
        || rel.starts_with("escape")
        || rel.starts_with("sym")
        || rel.starts_with("link")
}

fn resolve_gen() -> GenDesc {
    g::object([
        ("op", g::constant("resolve")),
        (
            "rel",
            g::element([
                "a.txt",
                "sub",
                "sub/a.txt",
                ".",
                "",
                "..",
                "../outside/secret.txt",
                "/etc/passwd",
                "a/../../etc",
                "sub\\..\\x",
                "nul\0x",
                "escape/secret.txt",
                "link/a.txt",
                "sym1/secret.txt",
            ]),
        ),
    ])
}

fn resolve_nofollow_gen() -> GenDesc {
    g::object([
        ("op", g::constant("resolve_nofollow")),
        (
            "rel",
            g::element([
                "a.txt",
                "sub",
                "sub/a.txt",
                ".",
                "",
                "..",
                "../outside/secret.txt",
                "/etc/passwd",
                "a/../../etc",
                "sub\\..\\x",
                "nul\0x",
                "escape/secret.txt",
                "link/a.txt",
                "sym1/secret.txt",
            ]),
        ),
    ])
}

fn resolve_create_gen() -> GenDesc {
    g::object([
        ("op", g::constant("resolve_create")),
        (
            "rel",
            g::element([
                "sub",
                "sub/new.txt",
                "newdir/new.txt",
                "a.txt",
                ".",
                "",
                "..",
                "../outside/new.txt",
                "/tmp/new.txt",
                "a/../../new.txt",
                "nul\0new",
                "escape/new.txt",
                "link/new.txt",
            ]),
        ),
    ])
}

pub struct PathMarkerTest;

impl Test for PathMarkerTest {
    type State = PathState;
    type Action = PathAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "core-path-marker".to_owned(),
            description: Some(
                "safe path resolution, marker round-trip/removal, drive states and top-level scan"
                    .to_owned(),
            ),
            max_steps: Some(14),
            bug: None,
            services: None,
            hosts: vec!["core".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("core", PathHost)
    }

    fn state(&self) -> PathState {
        PathState::default()
    }

    fn choices(&self, _w: &World<'_, PathState>) -> Vec<Choice<PathAction>> {
        vec![
            Choice::generated("resolve", resolve_gen()).weight(3),
            Choice::generated("resolve-nofollow", resolve_nofollow_gen()).weight(2),
            Choice::generated("resolve-create", resolve_create_gen()).weight(2),
            Choice::generated(
                "create-dir",
                g::object([
                    ("op", g::constant("create_dir")),
                    ("name", g::element(["d1", "d2", "pics", "sub"])),
                ]),
            ),
            Choice::generated(
                "create-file",
                g::object([
                    ("op", g::constant("create_file")),
                    (
                        "name",
                        g::element(["f1.txt", "f2.txt", "a.txt", "sub/a.txt"]),
                    ),
                    ("content", g::element(["hello", "x", ""])),
                ]),
            ),
            Choice::generated(
                "write-marker",
                g::object([
                    ("op", g::constant("write_marker")),
                    ("id", g::element(["drive-id", "other-id"])),
                    ("label", g::element(["Photos Drive", "Backup Drive"])),
                ]),
            ),
            Choice::exact(PathAction::ReadMarker),
            Choice::generated(
                "remove-marker",
                g::object([
                    ("op", g::constant("remove_marker")),
                    ("id", g::element(["drive-id", "other-id"])),
                ]),
            ),
            Choice::generated(
                "plant-symlink",
                g::object([
                    ("op", g::constant("plant_symlink")),
                    ("name", g::element(["sym1", "sym2"])),
                ]),
            ),
            Choice::exact(PathAction::Scan),
            Choice::generated(
                "drive-state",
                g::object([
                    ("op", g::constant("drive_state")),
                    ("index", g::int(0, DRIVE_STATES.len() as i64 - 1)),
                ]),
            ),
        ]
    }

    fn act(&self, w: &mut World<'_, PathState>, action: PathAction) -> Result<(), Failure> {
        w.send("core", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, PathState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let action = sent.decode::<PathAction>()?;
        let reply: PathReply = serde_json::from_value(reply)
            .map_err(|e| Failure::assert("reply", format!("invalid path reply: {e}")))?;
        match action {
            PathAction::CreateDir { .. } | PathAction::CreateFile { .. } => {
                if !reply.ok {
                    return Err(Failure::assert(
                        "benign-create-ok",
                        format!("benign create failed: {:?}", reply.error),
                    ));
                }
            }
            PathAction::WriteMarker { id, label } => {
                if !reply.ok {
                    return Err(Failure::assert(
                        "marker-write-ok",
                        format!("write_marker failed: {:?}", reply.error),
                    ));
                }
                let want = Marker::new(id, label);
                if reply.marker.as_ref() != Some(&want) {
                    return Err(Failure::mismatch("marker-write-read", &want, &reply.marker));
                }
                w.state.expected_marker = Some(want);
            }
            PathAction::ReadMarker => {
                if reply.marker != w.state.expected_marker {
                    return Err(Failure::mismatch(
                        "marker-roundtrip",
                        &w.state.expected_marker,
                        &reply.marker,
                    ));
                }
            }
            PathAction::RemoveMarker { id } => {
                if !reply.ok {
                    return Err(Failure::assert(
                        "remove-marker-ok",
                        format!("remove_marker failed: {:?}", reply.error),
                    ));
                }
                let before = w.state.expected_marker.clone();
                let expected_removed = before.as_ref().is_some_and(|m| m.id == id);
                if reply.removed != Some(expected_removed) {
                    return Err(Failure::assert(
                        "remove-marker-result",
                        format!(
                            "remove_marker({id}) returned {:?}, expected {expected_removed}",
                            reply.removed
                        ),
                    ));
                }
                let expected_after = if expected_removed { None } else { before };
                if reply.marker != expected_after {
                    return Err(Failure::mismatch(
                        "remove-marker-state",
                        &expected_after,
                        &reply.marker,
                    ));
                }
                w.state.expected_marker = expected_after;
            }
            PathAction::Resolve { rel } => {
                w.state.resolves += 1;
                validate_resolved(&mut w.state, &rel, &reply, false)?;
            }
            PathAction::ResolveNofollow { rel } => {
                w.state.resolves += 1;
                validate_resolved(&mut w.state, &rel, &reply, true)?;
            }
            PathAction::ResolveCreate { rel } => {
                w.state.resolves += 1;
                validate_created(&mut w.state, &rel, &reply)?;
            }
            PathAction::PlantSymlink { name } => {
                if !reply.ok {
                    return Err(Failure::assert(
                        "plant-symlink-ok",
                        format!("could not plant symlink {name}: {:?}", reply.error),
                    ));
                }
            }
            PathAction::Scan => {
                let app = w.app::<PathApp>("core");
                let expected = app.scan();
                if reply.scan.as_ref() != Some(&expected) {
                    return Err(Failure::mismatch(
                        "scan-matches-disk",
                        &expected,
                        &reply.scan,
                    ));
                }
                w.state.scans += 1;
            }
            PathAction::DriveState { .. } => {
                if reply.drive_roundtrip != Some(true) || !reply.ok {
                    return Err(Failure::assert(
                        "drive-state-roundtrip",
                        format!("drive state did not round-trip: {reply:?}"),
                    ));
                }
                let name = reply.drive_state.clone().ok_or_else(|| {
                    Failure::assert("drive-state-name", "drive state reply had no name")
                })?;
                if !DRIVE_STATES.iter().any(|state| state.as_str() == name) {
                    return Err(Failure::assert(
                        "drive-state-name",
                        format!("unknown drive state name {name:?}"),
                    ));
                }
                w.state.last_drive_state = Some(name);
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, PathState>) -> Result<(), Failure> {
        let app = w.app::<PathApp>("core");
        let snap: PathSnap = w
            .snapshot("core")
            .ok_or_else(|| Failure::assert("snapshot", "missing core snapshot"))
            .and_then(|value| {
                serde_json::from_value(value.clone())
                    .map_err(|e| Failure::assert("snapshot", format!("bad snapshot: {e}")))
            })?;
        if snap.marker != w.state.expected_marker {
            return Err(Failure::mismatch(
                "marker-matches-state",
                &w.state.expected_marker,
                &snap.marker,
            ));
        }
        if !snap.root_is_dir {
            return Err(Failure::assert(
                "drive-root-exists",
                "drive root is missing",
            ));
        }
        if w.state.escaped {
            return Err(Failure::assert(
                "no-path-escape",
                "a resolved path escaped the drive root",
            ));
        }
        let on_disk = scan_json(&scan_top_level(&app.drive));
        if snap.scan != on_disk {
            return Err(Failure::mismatch("scan-matches-disk", &on_disk, &snap.scan));
        }
        validate_scan(&snap.scan)?;
        if let Some(name) = &snap.drive_state {
            if !DRIVE_STATES.iter().any(|state| state.as_str() == name) {
                return Err(Failure::assert(
                    "drive-state-valid",
                    format!("snapshot drive state {name:?} is not a known state"),
                ));
            }
            if w.state.last_drive_state.as_deref() != Some(name.as_str()) {
                return Err(Failure::mismatch(
                    "drive-state-agrees",
                    &w.state.last_drive_state,
                    &snap.drive_state,
                ));
            }
        } else if w.state.last_drive_state.is_some() {
            return Err(Failure::assert(
                "drive-state-agrees",
                "snapshot lost the drive state set by the action",
            ));
        }
        Ok(())
    }
}

fn validate_resolved(
    state: &mut PathState,
    rel: &str,
    reply: &PathReply,
    nofollow: bool,
) -> Result<(), Failure> {
    let escape_expected = if nofollow {
        rel_is_escape(rel)
    } else {
        rel_is_escape(rel) && !rel.starts_with("link")
    };
    if reply.ok {
        if reply.inside != Some(true) {
            state.escaped = true;
            return Err(Failure::assert(
                "no-path-escape",
                format!("resolved {rel:?} but it is outside the root"),
            ));
        }
        if let Some(path) = &reply.path {
            if path.starts_with("..") || path.starts_with('/') {
                state.escaped = true;
                return Err(Failure::assert(
                    "no-path-escape",
                    format!("resolved {rel:?} to escaping path {path:?}"),
                ));
            }
        } else {
            return Err(Failure::assert(
                "resolved-path-present",
                format!("resolve {rel:?} succeeded without a path"),
            ));
        }
        if escape_expected {
            return Err(Failure::assert(
                "traversal-resolve-rejected",
                format!("malicious path {rel:?} resolved successfully"),
            ));
        }
    } else {
        if reply.error.is_none() {
            return Err(Failure::assert(
                "path-error-present",
                format!("failed resolve {rel:?} had no error kind"),
            ));
        }
        if !escape_expected {
            return Err(Failure::assert(
                "benign-resolve-ok",
                format!("benign path {rel:?} failed: {:?}", reply.error),
            ));
        }
    }
    Ok(())
}

fn validate_created(state: &mut PathState, rel: &str, reply: &PathReply) -> Result<(), Failure> {
    let escape_expected = rel_is_escape(rel);
    if reply.ok {
        if reply.inside != Some(true) {
            state.escaped = true;
            return Err(Failure::assert(
                "no-path-escape",
                format!("create-resolved {rel:?} is outside the root"),
            ));
        }
        if let Some(path) = &reply.path {
            if path.starts_with("..") || path.starts_with('/') {
                state.escaped = true;
                return Err(Failure::assert(
                    "no-path-escape",
                    format!("create-resolved {rel:?} to escaping path {path:?}"),
                ));
            }
        } else {
            return Err(Failure::assert(
                "created-path-present",
                format!("resolve_for_create {rel:?} succeeded without a path"),
            ));
        }
        if escape_expected {
            return Err(Failure::assert(
                "traversal-create-rejected",
                format!("malicious create path {rel:?} resolved successfully"),
            ));
        }
    } else {
        if reply.error.is_none() {
            return Err(Failure::assert(
                "create-error-present",
                format!("failed create resolve {rel:?} had no error kind"),
            ));
        }
        if !escape_expected {
            return Err(Failure::assert(
                "benign-create-resolve-ok",
                format!("benign create path {rel:?} failed: {:?}", reply.error),
            ));
        }
    }
    Ok(())
}

fn validate_scan(scan: &Value) -> Result<(), Failure> {
    let entries = scan["entries"]
        .as_array()
        .ok_or_else(|| Failure::assert("scan-shape", "scan entries is not an array"))?;
    let folders = scan["folders"].as_u64().unwrap_or(0);
    let files = scan["files"].as_u64().unwrap_or(0);
    let mut entry_folders = 0u64;
    let mut entry_files = 0u64;
    for entry in entries {
        let name = entry["name"]
            .as_str()
            .ok_or_else(|| Failure::assert("scan-shape", "scan entry has no name"))?;
        let kind = entry["kind"]
            .as_str()
            .ok_or_else(|| Failure::assert("scan-shape", "scan entry has no kind"))?;
        if is_hidden_name(name) {
            return Err(Failure::assert(
                "scan-preview-visible",
                format!("hidden entry {name:?} appeared in the preview"),
            ));
        }
        match kind {
            "folder" => entry_folders += 1,
            "file" => entry_files += 1,
            other => {
                return Err(Failure::assert(
                    "scan-kind-valid",
                    format!("unexpected scan entry kind {other:?}"),
                ));
            }
        }
    }
    if entry_folders > folders || entry_files > files {
        return Err(Failure::assert(
            "scan-counts-cover-preview",
            format!(
                "preview has {entry_folders} folders/{entry_files} files but summary has {folders}/{files}"
            ),
        ));
    }
    if entries.len() > 24 {
        return Err(Failure::assert(
            "scan-preview-capped",
            format!("scan preview has {} entries, over the cap", entries.len()),
        ));
    }
    Ok(())
}

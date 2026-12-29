//! Luna HTTP client shared by the desktop commands.

use std::io::Read;
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::dest::LunaRef;
use crate::rotate;

/// Luna's one message for a locked drive, matching `files::DRIVE_LOCKED_MSG`
/// on the daemon. Every consumer shows this state the same way.
pub const DRIVE_LOCKED_MESSAGE: &str =
    "This drive is locked. Enter its password to open its files.";

/// Why a drive cannot hold files right now. A native state, not a free-form
/// `unavailable` string: each variant has one badge and one helpful next step.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DriveState {
    Ready,
    Locked,
    Erasing,
    Disconnected,
    ReadOnly,
}

impl Default for DriveState {
    fn default() -> Self {
        Self::Ready
    }
}

impl DriveState {
    /// Short suffix shown on the drive pill, or `None` when it is usable.
    pub fn badge(self) -> Option<&'static str> {
        match self {
            Self::Ready => None,
            Self::Locked => Some("locked"),
            Self::Erasing => Some("being erased"),
            Self::Disconnected => Some("not plugged in"),
            Self::ReadOnly => Some("read only for you"),
        }
    }

    /// Heading for the state notice shown in place of a folder listing.
    pub fn title(self) -> Option<&'static str> {
        match self {
            Self::Ready => None,
            Self::Locked => Some("This drive is locked"),
            Self::Erasing => Some("Luna is erasing this drive"),
            Self::Disconnected => Some("This drive is not plugged in"),
            Self::ReadOnly => Some("You can't save to this drive"),
        }
    }

    /// What to do next, in plain words. `label` names the drive.
    pub fn help(self, label: &str) -> Option<String> {
        match self {
            Self::Ready => None,
            Self::Locked => Some(format!(
                "Enter the password for {label} on Luna's Files page."
            )),
            Self::Erasing => Some("Wait for Luna to finish erasing it.".into()),
            Self::Disconnected => Some(format!("Plug {label} in to Luna.")),
            Self::ReadOnly => Some("Ask an Admin for Write access to it.".into()),
        }
    }

    pub fn is_usable(self) -> bool {
        matches!(self, Self::Ready)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Drive {
    pub id: String,
    pub label: String,
    /// An older Luna sends none of the flags, so missing flags read as `Ready`.
    #[serde(default)]
    pub state: DriveState,
}

impl Drive {
    pub fn badge(&self) -> Option<&'static str> {
        self.state.badge()
    }

    pub fn help(&self) -> Option<String> {
        self.state.help(&self.label)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileEntry {
    pub name: String,
    pub kind: String,
    pub size: u64,
    pub modified: i64,
    /// True when this item is itself private (only its owner and people it is
    /// shared with can see it). Names, sizes and times are always the real ones.
    #[serde(default)]
    pub private: bool,
}

/// The one agent for Luna calls. ureq 3 waits forever by default, so a Luna
/// that stops answering would hang the app: every call gets a connect budget,
/// a wait for the reply, and an overall cap generous enough for one upload chunk.
fn agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| build_agent(true))
}

/// [`agent`] with the same time limits, except that a 4xx or 5xx comes back as
/// a response instead of an error. Luna says what went wrong in the body (a
/// taken name, a locked or erasing drive, a refused name), and the default
/// agent drops it. Pass the response through [`checked`].
fn lenient_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| build_agent(false))
}

fn build_agent(status_as_error: bool) -> ureq::Agent {
    ureq::Agent::new_with_config(
        ureq::Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(10)))
            .timeout_recv_response(Some(Duration::from_secs(60)))
            .timeout_global(Some(Duration::from_secs(600)))
            .http_status_as_error(status_as_error)
            .build(),
    )
}

type Resp = ureq::http::Response<ureq::Body>;

/// Luna's own `error` sentence and `code` from a failed reply, when it sent them.
fn error_body(resp: &mut Resp) -> (Option<String>, Option<String>) {
    let value: Option<serde_json::Value> = resp
        .body_mut()
        .with_config()
        .limit(64 * 1024)
        .read_json()
        .ok();
    let field = |name: &str| {
        value
            .as_ref()
            .and_then(|v| v.get(name))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    };
    (field("error"), field("code"))
}

/// Luna's own sentence on a failed reply, or a plain fallback for the status.
/// A 423 is always the same locked-drive state, so it always carries the one
/// contract sentence even when a reply has no JSON body.
fn failure_message(resp: &mut Resp, fallback: impl FnOnce(u16) -> String) -> String {
    let status = resp.status().as_u16();
    let (said, code) = error_body(resp);
    if status == 423 || code.as_deref() == Some("drive_locked") {
        return DRIVE_LOCKED_MESSAGE.to_string();
    }
    said.unwrap_or_else(|| fallback(status))
}

/// A successful reply, or what Luna said went wrong: its own sentence when it
/// sent one, otherwise a plain line for the status. A 401 means this app's
/// token is no longer accepted.
fn checked(mut resp: Resp) -> Result<Resp, String> {
    let status = resp.status().as_u16();
    if (200..300).contains(&status) {
        return Ok(resp);
    }
    if status == 401 {
        return Err(plain_status(401));
    }
    Err(failure_message(&mut resp, plain_status))
}

/// Whether an API failure means the drive locked while this app was using it.
pub fn is_drive_locked_message(err: &str) -> bool {
    err.trim() == DRIVE_LOCKED_MESSAGE
}

/// Whether an API error means stored credentials are no longer valid.
pub fn is_auth_failure(err: &str) -> bool {
    let t = err.trim();
    t == "unauthorized" || t == rotate::SIGNED_OUT_MESSAGE || t.contains("sign in again")
}

/// A plain line for an HTTP status, for when Luna's reply carries no sentence.
pub fn plain_status(status: u16) -> String {
    match status {
        401 => rotate::SIGNED_OUT_MESSAGE.into(),
        403 => "You don't have permission to do that on Luna.".into(),
        404 => "Luna couldn't find this drive, folder, or file. Make sure the drive is plugged in to Luna.".into(),
        409 => "A file with this name is already here. Rename it or choose another.".into(),
        413 => "Luna doesn't have enough free memory for this upload right now. Try again later."
            .into(),
        423 => DRIVE_LOCKED_MESSAGE.into(),
        429 => "Too many tries. Wait a few minutes and try again.".into(),
        507 => "This drive on Luna is full. Free up some space and try again.".into(),
        code if code >= 500 => "Luna had a problem and couldn't finish this. Try again.".into(),
        _ => "Luna refused this request.".into(),
    }
}

pub fn plain_connect_error(err: &ureq::Error) -> String {
    match err {
        ureq::Error::StatusCode(code) => plain_status(*code),
        other => {
            let text = other.to_string();
            if text.contains("Connection refused")
                || text.contains("failed to connect")
                || text.contains("Name or service not known")
                || text.contains("Temporary failure")
                || text.contains("timed out")
                || text.contains("Network is unreachable")
            {
                "Luna couldn't be reached. Check the address and that Luna is on, then try again."
                    .into()
            } else {
                "Couldn't talk to Luna. Check the address and your network, then try again.".into()
            }
        }
    }
}

/// Run one authenticated request. Reads `X-Luna-Token-Rotation` on every
/// response, persists a rotated token, and turns a 401 into the exact
/// signed-out message without retrying in a loop. Refuses to send anything
/// once there is no active signed-in session.
fn send_authed<F>(base_url: &str, _token: &str, mut call: F) -> Result<Resp, String>
where
    F: FnMut(&str, &str) -> Result<Resp, ureq::Error>,
{
    let base = base_url.trim_end_matches('/');
    for attempt in 0..=1 {
        let guard = rotate::request_lock();
        let Some(active) = rotate::active_for(base) else {
            return Err(rotate::SIGNED_OUT_MESSAGE.to_string());
        };
        if active.is_signed_out() {
            return Err(rotate::SIGNED_OUT_MESSAGE.to_string());
        }
        let token_now = active.token();
        if token_now.is_empty() {
            return Err(rotate::SIGNED_OUT_MESSAGE.to_string());
        }
        let resp = call(base, &token_now).map_err(|e| plain_connect_error(&e))?;
        if let Some(new_token) = rotate::rotation_header(resp.headers()) {
            rotate::apply_response_rotation(base, &token_now, &new_token);
        }
        if resp.status().as_u16() == 401 {
            let latest = active.token();
            if attempt == 0 && latest != token_now {
                // Another request rotated the token while this one was in
                // flight: try once with the replacement instead of treating
                // the race as a revoked token.
                drop(resp);
                drop(guard);
                continue;
            }
            rotate::note_signed_out(base, &token_now);
            return Err(rotate::SIGNED_OUT_MESSAGE.to_string());
        }
        drop(guard);
        return Ok(resp);
    }
    Err(rotate::SIGNED_OUT_MESSAGE.to_string())
}

/// What `GET /api/v1/auth/me` says about the signed-in account.
#[derive(Debug)]
pub struct AuthMe {
    pub username: String,
    pub id: String,
    pub display_name: String,
    pub token: String,
}

/// The one message for a code that Luna would not redeem.
pub const BAD_CODE_MESSAGE: &str =
    "That code didn't work. Choose Add a device in Luna -> Settings -> Devices for a new code.";

/// Redeem an enrollment code for an ordinary device token. The first request
/// with a code rotates it; the replacement comes back in
/// `X-Luna-Token-Rotation` and is returned as `token`.
pub fn redeem_code(base_url: &str, code: &str) -> Result<AuthMe, String> {
    let base = base_url.trim_end_matches('/');
    let code = code.trim();
    if code.is_empty() {
        return Err("Enter the code from Luna.".into());
    }
    let _guard = rotate::request_lock();
    let mut resp = lenient_agent()
        .get(&format!("{base}/api/v1/auth/me"))
        .header("Authorization", &format!("Bearer {code}"))
        .call()
        .map_err(|e| plain_connect_error(&e))?;
    let token = rotate::rotation_header(resp.headers()).unwrap_or_else(|| code.to_string());
    let status = resp.status().as_u16();
    if status == 401 {
        // A revision or reused code is still a code problem on this screen.
        return Err(BAD_CODE_MESSAGE.into());
    }
    if !(200..300).contains(&status) {
        let (said, _) = error_body(&mut resp);
        return Err(said.unwrap_or_else(|| "Luna couldn't check that code. Try again.".into()));
    }
    parse_auth_me(&mut resp, token).map_err(|_| BAD_CODE_MESSAGE.to_string())
}

/// Parse an `/auth/me` success body. `None` covers JSON Luna didn't send, a
/// `null` body for an unknown or revoked token, and a body with no username.
fn parse_auth_me(resp: &mut Resp, token: String) -> Result<AuthMe, ()> {
    let value: serde_json::Value = resp.body_mut().read_json().map_err(|_| ())?;
    if value.is_null() {
        return Err(());
    }
    let username = value
        .get("username")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or(())?
        .to_string();
    let id = value
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let display_name = value
        .get("display_name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .unwrap_or(&username)
        .to_string();
    Ok(AuthMe {
        username,
        id,
        display_name,
        token,
    })
}

/// Check the saved token (on app start, asking Luna to rotate it when the
/// one-hour minimum has passed).
pub fn auth_me_on_start(base_url: &str, token: &str) -> Result<(String, String, String), String> {
    auth_me_inner(base_url, token, true)
}

/// Check a token without asking for a rotation.
pub fn auth_me(base_url: &str, token: &str) -> Result<(String, String, String), String> {
    auth_me_inner(base_url, token, false)
}

fn auth_me_inner(
    base_url: &str,
    token: &str,
    rotate_on_start: bool,
) -> Result<(String, String, String), String> {
    let mut resp = send_authed(base_url, token, |base, tok| {
        let mut req = lenient_agent()
            .get(&format!("{base}/api/v1/auth/me"))
            .header("Authorization", &format!("Bearer {tok}"));
        if rotate_on_start {
            req = req.header(rotate::ROTATE_REQUEST_HEADER, rotate::ROTATE_REQUEST_VALUE);
        }
        req.call()
    })?;
    if !resp.status().is_success() {
        return Err("Luna couldn't check your sign-in. Try again.".into());
    }
    // A saved token that is unknown, revoked, or answered with an unreadable
    // body is no longer a live sign-in: ask the person to reconnect.
    let auth = parse_auth_me(&mut resp, String::new())
        .map_err(|_| rotate::SIGNED_OUT_MESSAGE.to_string())?;
    Ok((auth.username, auth.id, auth.display_name))
}

fn auth_get(
    base_url: &str,
    token: &str,
    path: &str,
) -> Result<ureq::http::Response<ureq::Body>, String> {
    let resp = send_authed(base_url, token, |base, tok| {
        lenient_agent()
            .get(&format!("{base}{path}"))
            .header("Authorization", &format!("Bearer {tok}"))
            .call()
    })?;
    checked(resp)
}

/// What Luna says about its API (`GET /api/v1/health`, no sign-in needed).
/// `Ok(None)` means Luna answered without a readable `api` block (or has no
/// health page at all): it predates the compatibility check. `Err` means Luna
/// could not be asked right now, which is not the same thing.
pub fn health_api(base_url: &str) -> Result<Option<crate::compat::ApiInfo>, String> {
    let url = format!("{}/api/v1/health", base_url.trim_end_matches('/'));
    match agent().get(&url).call() {
        Ok(mut resp) => {
            let body = resp
                .body_mut()
                .with_config()
                .limit(64 * 1024)
                .read_to_string()
                .unwrap_or_default();
            Ok(crate::compat::parse_api(&body))
        }
        Err(ureq::Error::StatusCode(404)) => Ok(None),
        Err(e) => Err(plain_connect_error(&e)),
    }
}

pub fn list_drives(base_url: &str, token: &str) -> Result<Vec<Drive>, String> {
    let mut resp = auth_get(base_url, token, "/api/v1/drives")?;
    if !resp.status().is_success() {
        return Err("Luna couldn't list your drives. Try again.".into());
    }
    let values: Vec<serde_json::Value> = resp
        .body_mut()
        .read_json()
        .map_err(|_| "Luna sent a drive list this app can't read. Try again.".to_string())?;
    Ok(values
        .into_iter()
        .filter_map(|v| {
            Some(Drive {
                id: v.get("id")?.as_str()?.to_string(),
                label: v.get("label")?.as_str()?.to_string(),
                state: drive_state(&v),
            })
        })
        .collect())
}

/// Which state a drive is in, from the flags Luna reports on
/// `GET /api/v1/drives`. A flag Luna doesn't send never counts against a drive.
fn drive_state(drive: &serde_json::Value) -> DriveState {
    let flag = |name: &str, want: bool| drive.get(name).and_then(|v| v.as_bool()) == Some(want);
    if flag("locked", true) {
        DriveState::Locked
    } else if flag("formatting", true) {
        DriveState::Erasing
    } else if flag("mounted", false) {
        DriveState::Disconnected
    } else if flag("writable", false) {
        DriveState::ReadOnly
    } else {
        DriveState::Ready
    }
}

pub fn list_files(
    base_url: &str,
    token: &str,
    drive_id: &str,
    path: &str,
) -> Result<Vec<FileEntry>, String> {
    let enc = urlencoding_path(path);
    // Keep 4xx/5xx bodies. The default agent turns those into StatusCode
    // errors and drops the JSON, so a missing drive database would read as
    // a generic connection failure instead of the remove-and-add message.
    let mut resp = send_authed(base_url, token, |base, tok| {
        lenient_agent()
            .get(&format!("{base}/api/v1/drives/{drive_id}/files?path={enc}"))
            .header("Authorization", &format!("Bearer {tok}"))
            .call()
    })?;
    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        // Luna's own message names the real cause (missing drive database,
        // locked drive, unknown path), so prefer it over a guess.
        return Err(failure_message(&mut resp, |status| {
            match status {
            403 => "You don't have permission to view this folder.".into(),
            404 => "Luna couldn't find this drive or folder. Make sure the drive is plugged in to Luna.".into(),
            _ => "Luna couldn't open that folder. Try again.".into(),
        }
        }));
    }
    // Only the fields sync reads, each still optional and loosely typed, so
    // an odd entry is skipped as before; parsing straight into this skips a
    // map per entry (a 50,000-file sync lists every folder every 30 s).
    #[derive(Deserialize)]
    struct Raw {
        name: Option<serde_json::Value>,
        kind: Option<serde_json::Value>,
        size: Option<serde_json::Value>,
        modified: Option<serde_json::Value>,
        private: Option<serde_json::Value>,
    }
    let values: Vec<Raw> = resp
        .body_mut()
        .read_json()
        .map_err(|_| "Luna sent a folder list this app can't read. Try again.".to_string())?;
    Ok(values
        .into_iter()
        .filter_map(|v| {
            let text = |v: Option<serde_json::Value>| match v? {
                serde_json::Value::String(s) => Some(s),
                _ => None,
            };
            Some(FileEntry {
                name: text(v.name)?,
                kind: text(v.kind)?,
                size: v.size?.as_u64().unwrap_or(0),
                modified: v.modified?.as_i64().unwrap_or(0),
                private: v.private.and_then(|p| p.as_bool()).unwrap_or(false),
            })
        })
        .collect())
}

/// One file's details (`GET …/files/stat`), or `None` when Luna has nothing
/// at that path. Sync uses it to check a single file instead of walking the
/// whole folder.
pub fn stat_file(
    base_url: &str,
    token: &str,
    drive_id: &str,
    path: &str,
) -> Result<Option<FileEntry>, String> {
    let enc = urlencoding_path(path);
    let mut resp = send_authed(base_url, token, |base, tok| {
        lenient_agent()
            .get(&format!(
                "{base}/api/v1/drives/{drive_id}/files/stat?path={enc}"
            ))
            .header("Authorization", &format!("Bearer {tok}"))
            .call()
    })?;
    match resp.status().as_u16() {
        200 => resp
            .body_mut()
            .read_json::<FileEntry>()
            .map(Some)
            .map_err(|_| "Luna sent file details this app can't read. Try again.".to_string()),
        404 => Ok(None),
        _ => Err(failure_message(&mut resp, |_| {
            "Luna couldn't check that file. Try again.".into()
        })),
    }
}

/// Create a folder. With `private`, only you (and people you share it with
/// one by one) can see it.
pub fn mkdir(
    base_url: &str,
    token: &str,
    drive_id: &str,
    path: &str,
    private: bool,
) -> Result<(), String> {
    let mut body = serde_json::json!({ "path": path });
    if private {
        body["private"] = serde_json::Value::Bool(true);
    }
    let mut resp = send_authed(base_url, token, |base, tok| {
        lenient_agent()
            .post(&format!("{base}/api/v1/drives/{drive_id}/files/mkdir"))
            .header("Authorization", &format!("Bearer {tok}"))
            .send_json(body.clone())
    })?;
    let status = resp.status().as_u16();
    if (200..300).contains(&status) {
        return Ok(());
    }
    // A 409 here can be a taken name or a drive that is busy being erased, and
    // a 423 means the drive locked: Luna's own sentence is the only truthful one.
    Err(failure_message(&mut resp, |status| match status {
        403 => "You don't have permission to create a folder here.".into(),
        404 => "Luna can't find the parent folder. Open it and try again.".into(),
        409 => "A folder with this name is already here. Choose another name.".into(),
        _ => "Luna couldn't create that folder. Try again.".into(),
    }))
}

pub fn delete_path(base_url: &str, token: &str, drive_id: &str, path: &str) -> Result<(), String> {
    let enc = urlencoding_path(path);
    let mut resp = send_authed(base_url, token, |base, tok| {
        lenient_agent()
            .delete(&format!("{base}/api/v1/drives/{drive_id}/files?path={enc}"))
            .header("Authorization", &format!("Bearer {tok}"))
            .call()
    })?;
    let status = resp.status().as_u16();
    if (200..300).contains(&status) {
        return Ok(());
    }
    let (said, code) = error_body(&mut resp);
    // The file being gone already is the goal. A drive that is missing is not.
    if status == 404 && code.as_deref() != Some("unknown_drive") {
        return Ok(());
    }
    if status == 423 || code.as_deref() == Some("drive_locked") {
        return Err(DRIVE_LOCKED_MESSAGE.into());
    }
    Err(said.unwrap_or_else(|| "Luna couldn't remove that file. Try again.".into()))
}

pub fn download_file(
    base_url: &str,
    token: &str,
    drive_id: &str,
    path: &str,
    dest: &Path,
) -> Result<(), String> {
    let enc = urlencoding_path(path);
    let mut resp = auth_get(
        base_url,
        token,
        &format!("/api/v1/drives/{drive_id}/files/content?path={enc}&download=1"),
    )?;
    if !resp.status().is_success() {
        return Err("Luna couldn't download that file. Try again.".into());
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|_| {
            "Couldn't create a folder on this computer for the download.".to_string()
        })?;
    }
    let tmp = dest.with_extension("luna-download-tmp");
    {
        let mut file = std::fs::File::create(&tmp)
            .map_err(|_| "Couldn't write the downloaded file on this computer.".to_string())?;
        let mut body = resp.body_mut().as_reader();
        std::io::copy(&mut body, &mut file)
            .map_err(|_| "Couldn't finish downloading that file.".to_string())?;
    }
    std::fs::rename(&tmp, dest)
        .map_err(|_| "Couldn't save the downloaded file on this computer.".to_string())?;
    Ok(())
}

/// Upload chunk size: what the web app and Android send, and the smallest
/// chunk lunad always accepts (`MIN_UPLOAD_CHUNK_BYTES`). 1 MiB chunks paid a
/// round trip per MiB (journey K5).
const CHUNK: usize = 8 * 1024 * 1024;

/// Upload `local` to `dest` / `remote_rel`.
///
/// When `overwrite` is true, complete uses `?overwrite=1` so an existing file at
/// that path is replaced. Use that only for ledger-authorized same-path updates.
/// New files and conflict copies must pass `overwrite: false`.
///
/// Returns the stored file's `modified` time as Luna reports it, when the
/// complete response carries one. Sync records it so the next listing does not
/// look like a remote change.
pub fn upload_file(
    base_url: &str,
    token: &str,
    dest: &LunaRef,
    local: &Path,
    remote_rel: &str,
    overwrite: bool,
) -> Result<Option<i64>, String> {
    let meta = std::fs::metadata(local)
        .map_err(|_| "Couldn't read that file on this computer.".to_string())?;
    let size = meta.len();
    let name = local
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file")
        .to_string();
    let full = if dest.path.is_empty() {
        remote_rel.to_string()
    } else if remote_rel.is_empty() {
        format!("{}/{}", dest.path, name)
    } else {
        format!("{}/{}", dest.path, remote_rel)
    };
    let dest_dir = full.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
    let file_name = full.rsplit('/').next().unwrap_or(&name);

    let mut body = serde_json::json!({
        "drive_id": dest.drive_id,
        "path": dest_dir,
        "name": file_name,
        "size": size
    });
    // Luna refuses to start an upload onto a taken name unless the request
    // says what to do about it; a replace says so up front.
    if overwrite {
        body["on_conflict"] = serde_json::Value::from("overwrite");
    }
    let created = send_authed(base_url, token, |base, tok| {
        lenient_agent()
            .post(&format!("{base}/api/v1/uploads"))
            .header("Authorization", &format!("Bearer {tok}"))
            .send_json(body.clone())
    })?;
    let mut created = checked(created)?;
    let created_val: serde_json::Value = created
        .body_mut()
        .read_json()
        .map_err(|_| "Luna couldn't start the upload. Try again.".to_string())?;
    let upload_id = created_val
        .get("upload_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Luna couldn't start the upload. Try again.".to_string())?
        .to_string();

    let mut file = std::fs::File::open(local)
        .map_err(|_| "Couldn't open that file on this computer.".to_string())?;
    let mut buf = vec![0u8; CHUNK];
    let mut start: u64 = 0;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|_| "Couldn't read that file on this computer.".to_string())?;
        if n == 0 {
            break;
        }
        let end = start + n as u64 - 1;
        let resp = send_authed(base_url, token, |base, tok| {
            lenient_agent()
                .put(&format!("{base}/api/v1/uploads/{upload_id}"))
                .header("Authorization", &format!("Bearer {tok}"))
                .header("Content-Range", &format!("bytes {start}-{end}/{size}"))
                .header("Content-Type", "application/octet-stream")
                .send(&buf[..n])
        })?;
        checked(resp)?;
        start += n as u64;
    }

    let complete = send_authed(base_url, token, |base, tok| {
        let url = if overwrite {
            format!("{base}/api/v1/uploads/{upload_id}/complete?overwrite=1")
        } else {
            format!("{base}/api/v1/uploads/{upload_id}/complete")
        };
        lenient_agent()
            .post(&url)
            .header("Authorization", &format!("Bearer {tok}"))
            .send_empty()
    })?;
    let mut complete = checked(complete)?;
    Ok(complete
        .body_mut()
        .read_json::<serde_json::Value>()
        .ok()
        .and_then(|v| v.get("modified")?.as_i64()))
}

fn urlencoding_path(path: &str) -> String {
    path.split('/')
        .map(|p| {
            let mut out = String::new();
            for b in p.bytes() {
                match b {
                    b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                        out.push(b as char)
                    }
                    _ => out.push_str(&format!("%{b:02X}")),
                }
            }
            out
        })
        .collect::<Vec<_>>()
        .join("%2F")
}

/// Recursively list files under a Luna folder as (relative path, entry).
/// One folder at a time on purpose: listing several at once was slower on a
/// busy Luna (measured on the Wyse 3040 stand-in, journey K3).
pub fn walk_remote_files(
    base_url: &str,
    token: &str,
    drive_id: &str,
    root_path: &str,
) -> Result<Vec<(String, FileEntry)>, String> {
    walk_remote_files_until(base_url, token, drive_id, root_path, &mut || true)
        .map(Option::unwrap_or_default)
}

/// [`walk_remote_files`] that asks `keep_going` between folders and stops
/// early (`Ok(None)`) when it says no, so a long walk can make way for
/// something more urgent.
pub fn walk_remote_files_until(
    base_url: &str,
    token: &str,
    drive_id: &str,
    root_path: &str,
    keep_going: &mut dyn FnMut() -> bool,
) -> Result<Option<Vec<(String, FileEntry)>>, String> {
    let mut out = Vec::new();
    let mut todo = vec![(root_path.to_string(), String::new())];
    while let Some((abs_path, rel)) = todo.pop() {
        let (dirs, files) = list_dir_entries(base_url, token, drive_id, &abs_path, &rel)?;
        todo.extend(dirs);
        out.extend(files);
        if !todo.is_empty() && !keep_going() {
            return Ok(None);
        }
    }
    Ok(Some(out))
}

/// One folder's listing, split into subfolders to walk next and files.
#[allow(clippy::type_complexity)]
fn list_dir_entries(
    base_url: &str,
    token: &str,
    drive_id: &str,
    abs_path: &str,
    rel: &str,
) -> Result<(Vec<(String, String)>, Vec<(String, FileEntry)>), String> {
    let entries = list_files(base_url, token, drive_id, abs_path)?;
    let (mut dirs, mut files) = (Vec::new(), Vec::new());
    for e in entries {
        if e.name.starts_with('.') {
            continue;
        }
        // A listing can be forged (plain HTTP on the LAN): a name with a
        // separator or `..` would escape the sync folder once joined
        // locally. Refuse the whole listing rather than skip-and-continue —
        // a skipped name would make its files look remotely deleted and
        // hide the attack as ordinary cleanup.
        if !crate::paths::valid_remote_name(&e.name) {
            return Err(
                "Luna listed a file name this computer can't store. Sync stopped.".to_string(),
            );
        }
        let child_rel = if rel.is_empty() {
            e.name.clone()
        } else {
            format!("{rel}/{}", e.name)
        };
        if e.kind == "dir" {
            let child_abs = if abs_path.is_empty() {
                e.name.clone()
            } else {
                format!("{abs_path}/{}", e.name)
            };
            dirs.push((child_abs, child_rel));
        } else if e.kind == "file" {
            files.push((child_rel, e));
        }
    }
    Ok((dirs, files))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn spawn_server() -> (
        String,
        std::thread::JoinHandle<()>,
        std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop2 = stop.clone();
        let handle = std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                if stop2.load(std::sync::atomic::Ordering::Relaxed) {
                    break;
                }
                let mut s = stream;
                // Read the head, then the body named by Content-Length: a
                // client may send them in separate writes.
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                loop {
                    let n = s.read(&mut buf).unwrap_or(0);
                    raw.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&raw).to_string();
                    let Some(head_end) = text.find("\r\n\r\n") else {
                        if n == 0 {
                            break;
                        }
                        continue;
                    };
                    let want = text[..head_end]
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("content-length")
                                .then(|| v.trim().parse::<usize>().ok())?
                        })
                        .unwrap_or(0);
                    if n == 0 || raw.len() >= head_end + 4 + want {
                        break;
                    }
                }
                let req = String::from_utf8_lossy(&raw);
                let (status, body) = if req.contains("/api/v1/auth/me") {
                    assert!(
                        req.to_ascii_lowercase()
                            .contains("authorization: bearer device-tok-456"),
                        "auth/me must send Bearer code/token"
                    );
                    (
                        200,
                        r#"{"id":"u1","username":"max","role":"admin"}"#.to_string(),
                    )
                } else if req.contains("/api/v1/drives") && !req.contains("/files") {
                    (200, r#"[{"id":"a","label":"Photos Drive","state":"as_is","fs_type":"ext4","device":"sda","mount_point":"/x","mounted":true,"locked":false,"encrypted":false,"writable":true,"caps":"rwx"},{"id":"b","label":"Vault","state":"as_is","fs_type":"ext4","device":"sdb","mount_point":"/y","mounted":true,"locked":true,"encrypted":true,"writable":true,"caps":"rwx"}]"#.to_string())
                } else if req.contains("/files/mkdir") {
                    (200, r#"{"ok":true}"#.to_string())
                } else if req.contains("missing-db") {
                    (
                        500,
                        r#"{"error":"Luna can't write its database to this drive, but your files are still on it. Free up space or check the drive's write-lock switch, then try again.","code":"missing_drive_db"}"#.to_string(),
                    )
                } else if req.contains("/files") {
                    (
                        200,
                        r#"[{"name":"Family","kind":"dir","size":0,"modified":1,"hidden":false}]"#
                            .to_string(),
                    )
                } else if (req.contains("POST /api/v1/uploads ")
                    || req.contains("POST /api/v1/uploads\r")
                    || (req.starts_with("POST /api/v1/uploads") && !req.contains("/complete")))
                    && !req.contains("on_conflict")
                {
                    // Like lunad: a taken name needs a decision at create.
                    (
                        409,
                        r#"{"error":"A file with this name is already here. Rename it or choose another.","code":"exists","existing_kind":"file"}"#.to_string(),
                    )
                } else if req.contains("POST /api/v1/uploads ")
                    || req.contains("POST /api/v1/uploads\r")
                    || (req.starts_with("POST /api/v1/uploads") && !req.contains("/complete"))
                {
                    (
                        200,
                        r#"{"upload_id":"up-1","received":0,"size":3,"name":"note.txt"}"#
                            .to_string(),
                    )
                } else if req.contains("/api/v1/uploads/up-1/complete?overwrite=1") {
                    (
                        200,
                        r#"{"name":"note.txt","kind":"file","size":3,"modified":1}"#.to_string(),
                    )
                } else if req.contains("/api/v1/uploads/up-1/complete") {
                    // Create-only complete: pretend the name already exists.
                    (409, r#"{"error":"exists"}"#.to_string())
                } else if req.contains("PUT /api/v1/uploads/up-1") {
                    (200, r#"{"upload_id":"up-1","received":3}"#.to_string())
                } else {
                    (404, "{}".to_string())
                };
                let resp = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });
        (format!("http://127.0.0.1:{port}"), handle, stop)
    }

    #[test]
    fn is_auth_failure_recognizes_credential_errors() {
        assert!(is_auth_failure("unauthorized"));
        assert!(is_auth_failure(rotate::SIGNED_OUT_MESSAGE));
        assert!(!is_auth_failure(
            "Luna couldn't be reached. Check the address and that Luna is on, then try again."
        ));
    }

    #[test]
    fn auth_me_null_or_unreadable_body_means_signed_out() {
        let _g = crate::session::test_env::lock();
        for body in ["null", "{}", "not json"] {
            rotate::clear();
            let base = canned_server(200, body);
            rotate::install(&base, "max", "tok");
            let err = auth_me(&base, "tok").unwrap_err();
            assert_eq!(err, rotate::SIGNED_OUT_MESSAGE, "body {body}");
            assert!(is_auth_failure(&err));
        }
        rotate::clear();
    }

    #[test]
    fn authed_requests_refuse_when_no_session_is_installed() {
        let _g = crate::session::test_env::lock();
        rotate::clear();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop2 = stop.clone();
        let accepted = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let accepted2 = accepted.clone();
        let handle = std::thread::spawn(move || {
            for mut s in listener.incoming().flatten() {
                if stop2.load(std::sync::atomic::Ordering::Relaxed) {
                    break;
                }
                accepted2.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let mut buf = [0u8; 4096];
                let _ = s.read(&mut buf);
                let _ = s.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n[]",
                );
            }
        });
        let err = list_drives(&base, "captured-old-token").unwrap_err();
        assert_eq!(err, rotate::SIGNED_OUT_MESSAGE);
        assert_eq!(accepted.load(std::sync::atomic::Ordering::Relaxed), 0);

        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = std::net::TcpStream::connect(base.trim_start_matches("http://"));
        drop(handle);
    }

    #[test]
    fn rotation_header_replaces_and_persists_the_token() {
        let _g = crate::session::test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        unsafe { std::env::set_var("LUNA_DESKTOP_DATA", dir.path()) };
        rotate::clear();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop2 = stop.clone();
        let handle = std::thread::spawn(move || {
            let mut seen = 0;
            for mut s in listener.incoming().flatten() {
                if stop2.load(std::sync::atomic::Ordering::Relaxed) {
                    break;
                }
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                seen += 1;
                let body = "[]";
                let extra = if seen == 1 {
                    assert!(req.contains("authorization: bearer old-tok"));
                    "X-Luna-Token-Rotation: new-tok\r\n"
                } else {
                    assert!(req.contains("authorization: bearer new-tok"));
                    ""
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });
        crate::session::save(&crate::session::SessionData {
            base_url: base.clone(),
            username: "max".into(),
            token: "old-tok".into(),
        })
        .unwrap();
        rotate::install(&base, "max", "old-tok");
        list_drives(&base, "old-tok").unwrap();
        assert_eq!(crate::session::load().unwrap().token, "new-tok");
        list_drives(&base, "old-tok").unwrap();
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        drop(handle);
        rotate::clear();
        unsafe { std::env::remove_var("LUNA_DESKTOP_DATA") };
    }

    #[test]
    fn rotation_header_on_error_response_is_persisted() {
        let _g = crate::session::test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        unsafe { std::env::set_var("LUNA_DESKTOP_DATA", dir.path()) };
        rotate::clear();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop2 = stop.clone();
        let handle = std::thread::spawn(move || {
            let mut seen = 0;
            for mut s in listener.incoming().flatten() {
                if stop2.load(std::sync::atomic::Ordering::Relaxed) {
                    break;
                }
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                seen += 1;
                let (status, body, extra) = if seen == 1 {
                    assert!(req.contains("authorization: bearer old-tok"));
                    (
                        "409 Conflict",
                        r#"{"error":"busy"}"#,
                        "X-Luna-Token-Rotation: new-tok\r\n",
                    )
                } else {
                    assert!(req.contains("authorization: bearer new-tok"));
                    ("200 OK", "[]", "")
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });
        crate::session::save(&crate::session::SessionData {
            base_url: base.clone(),
            username: "max".into(),
            token: "old-tok".into(),
        })
        .unwrap();
        rotate::install(&base, "max", "old-tok");
        let err = list_drives(&base, "old-tok").unwrap_err();
        assert_eq!(err, "busy");
        assert_eq!(crate::session::load().unwrap().token, "new-tok");
        list_drives(&base, "old-tok").unwrap();
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        drop(handle);
        rotate::clear();
        unsafe { std::env::remove_var("LUNA_DESKTOP_DATA") };
    }

    #[test]
    fn a_401_returns_the_exact_reconnect_message_and_stops_sending() {
        let _g = crate::session::test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        unsafe { std::env::set_var("LUNA_DESKTOP_DATA", dir.path()) };
        rotate::clear();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop2 = stop.clone();
        let accepted = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let accepted2 = accepted.clone();
        let handle = std::thread::spawn(move || {
            for mut s in listener.incoming().flatten() {
                if stop2.load(std::sync::atomic::Ordering::Relaxed) {
                    break;
                }
                accepted2.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let mut buf = [0u8; 4096];
                let _ = s.read(&mut buf);
                let body = r#"{"error":"This app needs to sign in again."}"#;
                let resp = format!(
                    "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });
        rotate::install(&base, "max", "tok");
        let err = list_drives(&base, "tok").unwrap_err();
        assert_eq!(err, rotate::SIGNED_OUT_MESSAGE);
        assert_eq!(accepted.load(std::sync::atomic::Ordering::Relaxed), 1);
        assert!(rotate::active_for(&base).unwrap().is_signed_out());
        assert_eq!(rotate::take_reauth_signal().as_deref(), Some(base.as_str()));
        // No more requests go out until a fresh code is connected.
        let err = list_drives(&base, "tok").unwrap_err();
        assert_eq!(err, rotate::SIGNED_OUT_MESSAGE);
        assert_eq!(accepted.load(std::sync::atomic::Ordering::Relaxed), 1);
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = std::net::TcpStream::connect(base.trim_start_matches("http://"));
        drop(handle);
        rotate::clear();
        unsafe { std::env::remove_var("LUNA_DESKTOP_DATA") };
    }

    #[test]
    fn redeem_code_and_drive_list_speak_the_luna_api() {
        let _g = crate::session::test_env::lock();
        rotate::clear();
        let (base, handle, stop) = spawn_server();
        let redeemed = redeem_code(&base, "device-tok-456").unwrap();
        assert_eq!(redeemed.username, "max");
        assert_eq!(redeemed.token, "device-tok-456");
        rotate::install(&base, "max", &redeemed.token);
        let drives = list_drives(&base, &redeemed.token).unwrap();
        assert_eq!(drives.len(), 2);
        assert_eq!(drives[0].id, "a");
        assert_eq!(drives[0].state, DriveState::Ready);
        // A locked drive is listed as a real state, with the step that fixes it.
        assert_eq!(drives[1].state, DriveState::Locked);
        assert_eq!(drives[1].badge(), Some("locked"));
        assert_eq!(
            drives[1].help().as_deref(),
            Some("Enter the password for Vault on Luna's Files page.")
        );
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        drop(handle);
        rotate::clear();
    }

    #[test]
    fn code_auth_me_and_drives() {
        let _g = crate::session::test_env::lock();
        rotate::clear();
        let (base, handle, stop) = spawn_server();
        rotate::install(&base, "max", "device-tok-456");
        let (username, id, _) = auth_me(&base, "device-tok-456").unwrap();
        assert_eq!(username, "max");
        assert_eq!(id, "u1");
        let drives = list_drives(&base, "device-tok-456").unwrap();
        assert_eq!(drives[0].label, "Photos Drive");
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        drop(handle);
        rotate::clear();
    }

    #[test]
    fn list_files_reports_a_missing_drive_database() {
        let _g = crate::session::test_env::lock();
        rotate::clear();
        let (base, handle, stop) = spawn_server();
        rotate::install(&base, "max", "device-tok-456");
        let err = list_files(&base, "device-tok-456", "a", "missing-db").unwrap_err();
        assert!(err.contains("can't write its database"), "{err}");
        assert!(err.contains("your files are still on it."), "{err}");
        assert!(!err.to_ascii_lowercase().contains("unplug"), "{err}");
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        drop(handle);
        rotate::clear();
    }

    #[test]
    fn list_files_and_mkdir_speak_api() {
        let _g = crate::session::test_env::lock();
        rotate::clear();
        let (base, handle, stop) = spawn_server();
        let redeemed = redeem_code(&base, "device-tok-456").unwrap();
        rotate::install(&base, "max", &redeemed.token);
        let files = list_files(&base, &redeemed.token, "a", "").unwrap();
        assert_eq!(files[0].name, "Family");
        mkdir(&base, &redeemed.token, "a", "Family/New", false).unwrap();
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        drop(handle);
        rotate::clear();
    }

    #[test]
    fn upload_file_sends_overwrite_query_when_replacing() {
        let _g = crate::session::test_env::lock();
        rotate::clear();
        let (base, handle, stop) = spawn_server();
        rotate::install(&base, "max", "device-tok-456");
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("note.txt");
        std::fs::write(&local, b"hi\n").unwrap();
        let dest = LunaRef {
            drive_id: "a".into(),
            path: "Docs".into(),
        };
        // A new-file upload onto a taken name is refused (at create, as lunad does).
        let err = upload_file(&base, "device-tok-456", &dest, &local, "note.txt", false)
            .expect_err("create-only upload should fail when the name exists");
        assert!(err.contains("already here"), "unexpected error: {err}");
        // Replace must say so at create (on_conflict) and complete
        // (?overwrite=1) and succeed, reporting Luna's mtime.
        let modified =
            upload_file(&base, "device-tok-456", &dest, &local, "note.txt", true).unwrap();
        assert_eq!(modified, Some(1));
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        drop(handle);
        rotate::clear();
    }

    /// Answers every request with one canned reply.
    fn canned_server(status: u16, body: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { break };
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                loop {
                    let n = s.read(&mut buf).unwrap_or(0);
                    raw.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&raw).to_string();
                    let Some(head_end) = text.find("\r\n\r\n") else {
                        if n == 0 {
                            break;
                        }
                        continue;
                    };
                    let want = text[..head_end]
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("content-length")
                                .then(|| v.trim().parse::<usize>().ok())?
                        })
                        .unwrap_or(0);
                    if n == 0 || raw.len() >= head_end + 4 + want {
                        break;
                    }
                }
                let _ = write!(
                    s,
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        base
    }

    const ERASING: &str =
        r#"{"error":"This drive is being erased. Wait for it to finish.","code":"drive_erasing"}"#;

    #[test]
    fn a_bad_code_gets_the_code_message_and_a_lockout_uses_lunas_sentence() {
        // A reused rotated token comes back 401 with the reconnect sentence;
        // redeeming a code must still show the code-specific message.
        let base = canned_server(401, r#"{"error":"This app needs to sign in again."}"#);
        let err = redeem_code(&base, "nope").unwrap_err();
        assert_eq!(err, BAD_CODE_MESSAGE);

        // Unknown or revoked tokens answer 200 with null.
        let base = canned_server(200, "null");
        let err = redeem_code(&base, "nope").unwrap_err();
        assert_eq!(err, BAD_CODE_MESSAGE);

        // A success body without a username is not a usable sign-in.
        let base = canned_server(200, r#"{"id":"u1"}"#);
        let err = redeem_code(&base, "nope").unwrap_err();
        assert_eq!(err, BAD_CODE_MESSAGE);

        let base = canned_server(
            429,
            r#"{"error":"Too many tries. Wait a few minutes and try again."}"#,
        );
        let err = redeem_code(&base, "nope").unwrap_err();
        assert_eq!(err, "Too many tries. Wait a few minutes and try again.");
    }

    #[test]
    fn a_busy_drive_is_not_reported_as_a_taken_name() {
        let _g = crate::session::test_env::lock();
        rotate::clear();
        // 409 also means "this drive is being erased". Luna's sentence says which.
        let base = canned_server(409, ERASING);
        rotate::install(&base, "max", "t");
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("note.txt");
        std::fs::write(&local, b"hi\n").unwrap();
        let dest = LunaRef {
            drive_id: "a".into(),
            path: String::new(),
        };
        let err = upload_file(&base, "t", &dest, &local, "note.txt", false).unwrap_err();
        assert!(err.contains("being erased"), "{err}");
        assert!(!err.contains("already here"), "{err}");
        let err = mkdir(&base, "t", "a", "New", false).unwrap_err();
        assert!(err.contains("being erased"), "{err}");
        rotate::clear();
    }

    #[test]
    fn a_refused_name_shows_lunas_reason() {
        let _g = crate::session::test_env::lock();
        rotate::clear();
        let base = canned_server(
            400,
            r#"{"error":"This drive can't store a name with a colon. Rename it and try again.","code":"bad_name"}"#,
        );
        rotate::install(&base, "max", "t");
        let err = auth_get(&base, "t", "/api/v1/drives").unwrap_err();
        assert!(err.contains("colon"), "{err}");
        rotate::clear();
    }

    #[test]
    fn removing_a_file_that_is_already_gone_is_fine_but_a_missing_drive_is_not() {
        let _g = crate::session::test_env::lock();
        rotate::clear();
        let gone = canned_server(
            404,
            r#"{"error":"Luna can't find that file or folder.","code":"not_found"}"#,
        );
        rotate::install(&gone, "max", "t");
        delete_path(&gone, "t", "a", "x.txt").unwrap();
        let no_drive = canned_server(
            404,
            r#"{"error":"Luna can't find this drive. Make sure it is plugged in.","code":"unknown_drive"}"#,
        );
        rotate::install(&no_drive, "max", "t");
        let err = delete_path(&no_drive, "t", "a", "x.txt").unwrap_err();
        assert!(err.contains("can't find this drive"), "{err}");
        rotate::clear();
    }

    #[test]
    fn drive_flags_decide_whether_a_drive_can_hold_files() {
        let state = |v: &str| drive_state(&serde_json::from_str(v).unwrap());
        assert_eq!(state(r#"{"locked":true}"#), DriveState::Locked);
        assert_eq!(state(r#"{"formatting":true}"#), DriveState::Erasing);
        assert_eq!(state(r#"{"mounted":false}"#), DriveState::Disconnected);
        assert_eq!(state(r#"{"writable":false}"#), DriveState::ReadOnly);
        assert_eq!(
            state(r#"{"mounted":true,"locked":false,"writable":true}"#),
            DriveState::Ready
        );
        // An older Luna that sends no flags is never held against a drive.
        assert_eq!(state(r#"{"id":"a","label":"x"}"#), DriveState::Ready);
        for (s, badge, title) in [
            (DriveState::Ready, None, None),
            (
                DriveState::Locked,
                Some("locked"),
                Some("This drive is locked"),
            ),
            (
                DriveState::Erasing,
                Some("being erased"),
                Some("Luna is erasing this drive"),
            ),
            (
                DriveState::Disconnected,
                Some("not plugged in"),
                Some("This drive is not plugged in"),
            ),
            (
                DriveState::ReadOnly,
                Some("read only for you"),
                Some("You can't save to this drive"),
            ),
        ] {
            assert_eq!(s.badge(), badge);
            assert_eq!(s.title(), title);
            assert_eq!(s.is_usable(), s == DriveState::Ready);
            assert_eq!(s.help("Vault").is_some(), badge.is_some());
        }
    }

    #[test]
    fn a_423_mid_session_always_reports_the_locked_state() {
        let _g = crate::session::test_env::lock();
        rotate::clear();
        let base = canned_server(
            423,
            r#"{"error":"This drive is locked. Enter its password to open its files.","code":"drive_locked"}"#,
        );
        rotate::install(&base, "max", "t");
        for err in [
            list_files(&base, "t", "vault", "").unwrap_err(),
            stat_file(&base, "t", "vault", "x.txt").unwrap_err(),
            mkdir(&base, "t", "vault", "New", false).unwrap_err(),
            delete_path(&base, "t", "vault", "x.txt").unwrap_err(),
        ] {
            assert_eq!(err, DRIVE_LOCKED_MESSAGE);
            assert!(is_drive_locked_message(&err));
        }
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("note.txt");
        std::fs::write(&local, b"hi\n").unwrap();
        let dest = LunaRef {
            drive_id: "vault".into(),
            path: String::new(),
        };
        assert_eq!(
            upload_file(&base, "t", &dest, &local, "note.txt", false).unwrap_err(),
            DRIVE_LOCKED_MESSAGE
        );
        rotate::clear();
    }

    /// Serves folder listings by `path=` query, one request per connection.
    fn listing_server(listings: Vec<(&'static str, &'static str)>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { break };
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let path = req
                    .split_once("path=")
                    .map(|(_, r)| r.split([' ', '&']).next().unwrap_or(""))
                    .unwrap_or("");
                let body = listings
                    .iter()
                    .find(|(p, _)| *p == path)
                    .map(|(_, b)| *b)
                    .unwrap_or("[]");
                let _ = write!(
                    s,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        base
    }

    #[test]
    fn walk_remote_files_lists_nested_files_and_skips_odd_entries() {
        let _g = crate::session::test_env::lock();
        rotate::clear();
        let base = listing_server(vec![
            (
                "Root",
                r#"[{"name":"A","kind":"dir","size":0,"modified":1},
                    {"name":"x.txt","kind":"file","size":3,"modified":5,"extra":true},
                    {"name":".hidden","kind":"file","size":1,"modified":1},
                    {"name":"no-kind","size":1,"modified":1},
                    {"name":7,"kind":"file","size":1,"modified":1}]"#,
            ),
            (
                "Root%2FA",
                r#"[{"name":"y.txt","kind":"file","size":"big","modified":9,"private":true}]"#,
            ),
        ]);
        rotate::install(&base, "max", "t");
        let mut files = walk_remote_files(&base, "t", "d", "Root").unwrap();
        files.sort_by(|a, b| a.0.cmp(&b.0));
        let got: Vec<_> = files
            .iter()
            .map(|(rel, e)| (rel.as_str(), e.size, e.modified, e.private))
            .collect();
        // A size that isn't a number reads as 0, as before the typed parse.
        assert_eq!(got, vec![("A/y.txt", 0, 9, true), ("x.txt", 3, 5, false)]);
        rotate::clear();
    }

    #[test]
    fn walk_remote_files_refuses_a_listing_with_an_unsafe_name() {
        let _g = crate::session::test_env::lock();
        rotate::clear();
        let base = listing_server(vec![(
            "Root",
            r#"[{"name":"a/b","kind":"dir","size":0,"modified":1}]"#,
        )]);
        rotate::install(&base, "max", "t");
        let err = walk_remote_files(&base, "t", "d", "Root").unwrap_err();
        assert!(err.contains("can't store"), "unexpected error: {err}");
        rotate::clear();
    }

    #[test]
    fn walk_remote_files_until_stops_between_folders() {
        let _g = crate::session::test_env::lock();
        rotate::clear();
        let base = listing_server(vec![
            (
                "Root",
                r#"[{"name":"A","kind":"dir","size":0,"modified":1}]"#,
            ),
            (
                "Root%2FA",
                r#"[{"name":"y.txt","kind":"file","size":1,"modified":1}]"#,
            ),
        ]);
        rotate::install(&base, "max", "t");
        let mut asked = 0;
        let got = walk_remote_files_until(&base, "t", "d", "Root", &mut || {
            asked += 1;
            false
        })
        .unwrap();
        assert!(got.is_none());
        assert_eq!(asked, 1);
        rotate::clear();
    }
}

//! Luna HTTP client shared by the desktop commands.

use std::io::Read;
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::dest::LunaRef;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Drive {
    pub id: String,
    pub label: String,
    /// Why Luna can't use this drive for files right now, in a few words
    /// (`None` when it can). An older Luna sends none of the flags, so a
    /// missing flag never reads as a problem.
    #[serde(default)]
    pub unavailable: Option<String>,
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

/// A successful reply, or what Luna said went wrong: its own sentence when it
/// sent one, otherwise a plain line for the status. A 401 always means the
/// access token is no longer accepted.
fn checked(mut resp: Resp) -> Result<Resp, String> {
    let status = resp.status().as_u16();
    if (200..300).contains(&status) {
        return Ok(resp);
    }
    if status == 401 {
        return Err(plain_status(401));
    }
    let (said, _) = error_body(&mut resp);
    Err(said.unwrap_or_else(|| plain_status(status)))
}

/// Whether an API error means stored credentials are no longer valid.
pub fn is_auth_failure(err: &str) -> bool {
    let t = err.trim();
    t == "unauthorized" || t.contains("didn't work") || t.contains("access token didn't work")
}

/// A plain line for an HTTP status, for when Luna's reply carries no sentence.
pub fn plain_status(status: u16) -> String {
    match status {
        // Every signed-in call uses an access token, so a 401 means Luna no
        // longer accepts it. Keep "didn't work": `is_auth_failure` keys off it.
        401 => "That access token didn't work. Create a new one in Luna -> Settings -> Security."
            .into(),
        403 => "You don't have permission to do that on Luna.".into(),
        404 => "Luna couldn't find this drive, folder, or file. Make sure the drive is plugged in to Luna.".into(),
        409 => "A file with this name is already here. Rename it or choose another.".into(),
        413 => "Luna doesn't have enough free memory for this upload right now. Try again later."
            .into(),
        423 => "This drive is locked. Open Luna in a browser and enter the drive's password."
            .into(),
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

pub fn login(base_url: &str, username: &str, password: &str) -> Result<String, String> {
    let cookies = session_login_cookies(base_url, username, password)?;
    let token = create_device_token(base_url, &cookies, crate::product_name())?;
    let _ = drop_session_cookie(base_url, &cookies);
    Ok(token)
}

struct SessionCookies {
    /// Full Cookie header value: `luna_session=…; luna_csrf=…`
    cookie_header: String,
    csrf: Option<String>,
}

fn session_login_cookies(
    base_url: &str,
    username: &str,
    password: &str,
) -> Result<SessionCookies, String> {
    let body = serde_json::json!({ "username": username, "password": password });
    let mut resp = lenient_agent()
        .post(&format!(
            "{}/api/v1/auth/login",
            base_url.trim_end_matches('/')
        ))
        .send_json(body)
        .map_err(|e| plain_connect_error(&e))?;
    let status = resp.status().as_u16();
    if status == 401 {
        return Err("That username or password didn't work. Check them and try again.".into());
    }
    if !resp.status().is_success() {
        // Luna says why in its own words (too many tries, a blocked request).
        let (said, _) = error_body(&mut resp);
        return Err(said.unwrap_or_else(|| {
            "Luna couldn't sign you in. Check the address and try again.".into()
        }));
    }
    let mut session = None;
    let mut csrf = None;
    for value in resp.headers().get_all("set-cookie") {
        let Ok(raw) = value.to_str() else { continue };
        let pair = raw.split(';').next().unwrap_or("").trim();
        if let Some(rest) = pair.strip_prefix("luna_session=") {
            session = Some(format!("luna_session={rest}"));
        } else if let Some(rest) = pair.strip_prefix("luna_csrf=") {
            csrf = Some(rest.to_string());
        }
    }
    let session =
        session.ok_or_else(|| "Luna did not start a sign-in session. Try again.".to_string())?;
    let cookie_header = match &csrf {
        Some(token) => format!("{session}; luna_csrf={token}"),
        None => session,
    };
    Ok(SessionCookies {
        cookie_header,
        csrf,
    })
}

fn create_device_token(
    base_url: &str,
    cookies: &SessionCookies,
    name: &str,
) -> Result<String, String> {
    let body = serde_json::json!({ "name": name });
    let mut req = lenient_agent()
        .post(&format!(
            "{}/api/v1/device-tokens",
            base_url.trim_end_matches('/')
        ))
        .header("Cookie", &cookies.cookie_header);
    if let Some(csrf) = &cookies.csrf {
        req = req.header("X-CSRF-Token", csrf);
    }
    let mut resp = req.send_json(body).map_err(|e| plain_connect_error(&e))?;
    if !resp.status().is_success() {
        let (said, _) = error_body(&mut resp);
        return Err(said.unwrap_or_else(|| {
            if resp.status() == 403 {
                "Luna blocked the sign-in request. Check the address and try again.".into()
            } else {
                "Luna did not return an access token. Try again.".into()
            }
        }));
    }
    let value: serde_json::Value = resp
        .body_mut()
        .read_json()
        .map_err(|_| "Luna did not return an access token.".to_string())?;
    value
        .get("token")
        .and_then(|t| t.as_str())
        .map(String::from)
        .ok_or_else(|| "Luna did not return an access token.".to_string())
}

fn drop_session_cookie(base_url: &str, cookies: &SessionCookies) -> Result<(), String> {
    let mut req = agent()
        .post(&format!(
            "{}/api/v1/auth/logout",
            base_url.trim_end_matches('/')
        ))
        .header("Cookie", &cookies.cookie_header);
    if let Some(csrf) = &cookies.csrf {
        req = req.header("X-CSRF-Token", csrf);
    }
    req.send_empty().map_err(|e| plain_connect_error(&e))?;
    Ok(())
}

fn auth_get(
    base_url: &str,
    token: &str,
    path: &str,
) -> Result<ureq::http::Response<ureq::Body>, String> {
    let resp = lenient_agent()
        .get(&format!("{}{path}", base_url.trim_end_matches('/')))
        .header("Authorization", &format!("Bearer {token}"))
        .call()
        .map_err(|e| plain_connect_error(&e))?;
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

/// Who this access token belongs to: username, id, and display name (the
/// username when the account has no display name). Used when signing in with
/// a pasted token.
pub fn auth_me(base_url: &str, token: &str) -> Result<(String, String, String), String> {
    let mut resp = auth_get(base_url, token, "/api/v1/auth/me")?;
    if resp.status() == 401 {
        return Err(
            "That access token didn't work. Create a new one in Luna -> Settings -> Security."
                .into(),
        );
    }
    if !resp.status().is_success() {
        return Err("Luna couldn't check that access token. Try again.".into());
    }
    let value: serde_json::Value = resp
        .body_mut()
        .read_json()
        .map_err(|_| "Luna sent a sign-in reply this app can't read. Try again.".to_string())?;
    if value.is_null() {
        return Err(
            "That access token didn't work. Create a new one in Luna -> Settings -> Security."
                .into(),
        );
    }
    let username = value
        .get("username")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            "That access token didn't work. Create a new one in Luna -> Settings -> Security."
                .to_string()
        })?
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
    Ok((username, id, display_name))
}

pub fn list_drives(base_url: &str, token: &str) -> Result<Vec<Drive>, String> {
    let mut resp = auth_get(base_url, token, "/api/v1/drives")?;
    if resp.status() == 401 {
        return Err("unauthorized".into());
    }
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
                unavailable: drive_unavailable(&v),
            })
        })
        .collect())
}

/// Why a drive can't hold files right now, from the flags Luna reports on
/// `GET /api/v1/drives`. A flag Luna doesn't send never counts against a drive.
fn drive_unavailable(drive: &serde_json::Value) -> Option<String> {
    let flag = |name: &str, want: bool| drive.get(name).and_then(|v| v.as_bool()) == Some(want);
    if flag("locked", true) {
        Some("locked".to_string())
    } else if flag("formatting", true) {
        Some("being erased".to_string())
    } else if flag("mounted", false) {
        Some("not plugged in".to_string())
    } else if flag("writable", false) {
        Some("read only for you".to_string())
    } else {
        None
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
    let mut resp = agent()
        .get(&format!(
            "{}/api/v1/drives/{drive_id}/files?path={enc}",
            base_url.trim_end_matches('/')
        ))
        .config()
        .http_status_as_error(false)
        .build()
        .header("Authorization", &format!("Bearer {token}"))
        .call()
        .map_err(|e| plain_connect_error(&e))?;
    let status = resp.status().as_u16();
    if status == 401 {
        return Err("unauthorized".into());
    }
    if !(200..300).contains(&status) {
        // Luna's own message names the real cause (missing drive database,
        // locked drive, unknown path), so prefer it over a guess.
        let parsed: Option<serde_json::Value> = resp.body_mut().read_json().ok();
        if let Some(msg) = parsed
            .as_ref()
            .and_then(|v| v.get("error"))
            .and_then(|e| e.as_str())
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            return Err(msg.to_string());
        }
        if status == 403 {
            return Err("You don't have permission to view this folder.".into());
        }
        if status == 404 {
            return Err(
                "Luna couldn't find this drive or folder. Make sure the drive is plugged in to Luna.".into(),
            );
        }
        return Err("Luna couldn't open that folder. Try again.".into());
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
    let mut resp = agent()
        .get(&format!(
            "{}/api/v1/drives/{drive_id}/files/stat?path={enc}",
            base_url.trim_end_matches('/')
        ))
        .config()
        .http_status_as_error(false)
        .build()
        .header("Authorization", &format!("Bearer {token}"))
        .call()
        .map_err(|e| plain_connect_error(&e))?;
    match resp.status().as_u16() {
        200 => resp
            .body_mut()
            .read_json::<FileEntry>()
            .map(Some)
            .map_err(|_| "Luna sent file details this app can't read. Try again.".to_string()),
        401 => Err("unauthorized".into()),
        404 => Ok(None),
        _ => Err("Luna couldn't check that file. Try again.".into()),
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
    let mut resp = lenient_agent()
        .post(&format!(
            "{}/api/v1/drives/{drive_id}/files/mkdir",
            base_url.trim_end_matches('/')
        ))
        .header("Authorization", &format!("Bearer {token}"))
        .send_json(body)
        .map_err(|e| plain_connect_error(&e))?;
    let status = resp.status().as_u16();
    if (200..300).contains(&status) {
        return Ok(());
    }
    if status == 401 {
        return Err("unauthorized".into());
    }
    // A 409 here can be a taken name or a drive that is busy being erased, so
    // Luna's own sentence is the only truthful one.
    let (said, _) = error_body(&mut resp);
    Err(said.unwrap_or_else(|| match status {
        403 => "You don't have permission to create a folder here.".into(),
        404 => "Luna can't find the parent folder. Open it and try again.".into(),
        409 => "A folder with this name is already here. Choose another name.".into(),
        _ => "Luna couldn't create that folder. Try again.".into(),
    }))
}

pub fn delete_path(base_url: &str, token: &str, drive_id: &str, path: &str) -> Result<(), String> {
    let enc = urlencoding_path(path);
    let mut resp = lenient_agent()
        .delete(&format!(
            "{}/api/v1/drives/{drive_id}/files?path={enc}",
            base_url.trim_end_matches('/')
        ))
        .header("Authorization", &format!("Bearer {token}"))
        .call()
        .map_err(|e| plain_connect_error(&e))?;
    let status = resp.status().as_u16();
    if (200..300).contains(&status) {
        return Ok(());
    }
    if status == 401 {
        return Err("unauthorized".into());
    }
    let (said, code) = error_body(&mut resp);
    // The file being gone already is the goal. A drive that is missing is not.
    if status == 404 && code.as_deref() != Some("unknown_drive") {
        return Ok(());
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
    if resp.status() == 401 {
        return Err("unauthorized".into());
    }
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
    let created = lenient_agent()
        .post(&format!(
            "{}/api/v1/uploads",
            base_url.trim_end_matches('/')
        ))
        .header("Authorization", &format!("Bearer {token}"))
        .send_json(body)
        .map_err(|e| plain_connect_error(&e))?;
    let mut created = checked(created)?;
    let created_val: serde_json::Value = created
        .body_mut()
        .read_json()
        .map_err(|_| "Luna couldn't start the upload. Try again.".to_string())?;
    let upload_id = created_val
        .get("upload_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Luna couldn't start the upload. Try again.".to_string())?;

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
        let resp = lenient_agent()
            .put(&format!(
                "{}/api/v1/uploads/{upload_id}",
                base_url.trim_end_matches('/')
            ))
            .header("Authorization", &format!("Bearer {token}"))
            .header("Content-Range", &format!("bytes {start}-{end}/{size}"))
            .header("Content-Type", "application/octet-stream")
            .send(&buf[..n])
            .map_err(|e| plain_connect_error(&e))?;
        checked(resp)?;
        start += n as u64;
    }

    let complete_url = if overwrite {
        format!(
            "{}/api/v1/uploads/{upload_id}/complete?overwrite=1",
            base_url.trim_end_matches('/')
        )
    } else {
        format!(
            "{}/api/v1/uploads/{upload_id}/complete",
            base_url.trim_end_matches('/')
        )
    };
    let complete = lenient_agent()
        .post(&complete_url)
        .header("Authorization", &format!("Bearer {token}"))
        .send_empty()
        .map_err(|e| plain_connect_error(&e))?;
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
                let extra = if req.contains("/api/v1/auth/login") {
                    "Set-Cookie: luna_session=sess-cookie; Path=/\r\nSet-Cookie: luna_csrf=csrf-tok; Path=/\r\n"
                } else {
                    ""
                };
                let (status, body) = if req.contains("/api/v1/auth/login") {
                    (
                        200,
                        r#"{"ok":true,"id":"u1","username":"max","display_name":"Max","role":"admin"}"#
                            .to_string(),
                    )
                } else if req.contains("/api/v1/auth/me") {
                    assert!(
                        req.to_ascii_lowercase()
                            .contains("authorization: bearer device-tok-456"),
                        "auth/me must send Bearer access token"
                    );
                    (
                        200,
                        r#"{"id":"u1","username":"max","role":"admin"}"#.to_string(),
                    )
                } else if req.contains("/api/v1/auth/logout") {
                    assert!(
                        req.to_ascii_lowercase().contains("x-csrf-token: csrf-tok"),
                        "logout must send CSRF"
                    );
                    (200, r#"{"ok":true}"#.to_string())
                } else if req.contains("/api/v1/device-tokens") {
                    assert!(
                        req.to_ascii_lowercase()
                            .contains("cookie: luna_session=sess-cookie"),
                        "device-token mint must reuse the login session cookie"
                    );
                    assert!(
                        req.to_ascii_lowercase().contains("x-csrf-token: csrf-tok"),
                        "device-token mint must send CSRF"
                    );
                    assert!(
                        req.to_ascii_lowercase().contains("luna_csrf=csrf-tok"),
                        "device-token mint must include csrf cookie"
                    );
                    (
                        200,
                        r#"{"id":"dt-1","name":"Luna Desktop","token":"device-tok-456","revoked":false}"#.to_string(),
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
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{extra}\r\n{}",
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
        assert!(is_auth_failure(
            "That access token didn't work. Create a new one in Luna -> Settings -> Security."
        ));
        assert!(is_auth_failure(
            "That username or password didn't work. Check them and try again."
        ));
        assert!(!is_auth_failure(
            "Luna couldn't be reached. Check the address and that Luna is on, then try again."
        ));
    }

    #[test]
    fn login_and_drive_list_speak_the_luna_api() {
        let (base, handle, stop) = spawn_server();
        let token = login(&base, "max", "hunter22hunter").unwrap();
        assert_eq!(token, "device-tok-456");
        let drives = list_drives(&base, &token).unwrap();
        assert_eq!(drives.len(), 2);
        assert_eq!(drives[0].id, "a");
        assert_eq!(drives[0].unavailable, None);
        // A locked drive is listed, but marked so nobody picks it by mistake.
        assert_eq!(drives[1].unavailable.as_deref(), Some("locked"));
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        drop(handle);
    }

    #[test]
    fn access_token_auth_me_and_drives() {
        let (base, handle, stop) = spawn_server();
        let (username, id, _) = auth_me(&base, "device-tok-456").unwrap();
        assert_eq!(username, "max");
        assert_eq!(id, "u1");
        let drives = list_drives(&base, "device-tok-456").unwrap();
        assert_eq!(drives[0].label, "Photos Drive");
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        drop(handle);
    }

    #[test]
    fn list_files_reports_a_missing_drive_database() {
        let (base, handle, stop) = spawn_server();
        let err = list_files(&base, "device-tok-456", "a", "missing-db").unwrap_err();
        assert!(err.contains("can't write its database"), "{err}");
        assert!(err.contains("your files are still on it."), "{err}");
        assert!(!err.to_ascii_lowercase().contains("unplug"), "{err}");
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        drop(handle);
    }

    #[test]
    fn list_files_and_mkdir_speak_api() {
        let (base, handle, stop) = spawn_server();
        let token = login(&base, "max", "hunter22hunter").unwrap();
        let files = list_files(&base, &token, "a", "").unwrap();
        assert_eq!(files[0].name, "Family");
        mkdir(&base, &token, "a", "Family/New", false).unwrap();
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        drop(handle);
    }

    #[test]
    fn upload_file_sends_overwrite_query_when_replacing() {
        let (base, handle, stop) = spawn_server();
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
    fn a_wrong_password_says_so_and_a_lockout_uses_lunas_sentence() {
        let base = canned_server(401, r#"{"error":"That username or password is wrong."}"#);
        let err = login(&base, "max", "nope").unwrap_err();
        assert!(err.contains("username or password"), "{err}");
        assert!(!err.contains("access token"), "{err}");

        let base = canned_server(
            429,
            r#"{"error":"Too many tries. Wait a few minutes and try again."}"#,
        );
        let err = login(&base, "max", "nope").unwrap_err();
        assert_eq!(err, "Too many tries. Wait a few minutes and try again.");
    }

    #[test]
    fn a_busy_drive_is_not_reported_as_a_taken_name() {
        // 409 also means "this drive is being erased". Luna's sentence says which.
        let base = canned_server(409, ERASING);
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
    }

    #[test]
    fn a_refused_name_shows_lunas_reason() {
        let base = canned_server(
            400,
            r#"{"error":"This drive can't store a name with a colon. Rename it and try again.","code":"bad_name"}"#,
        );
        let err = auth_get(&base, "t", "/api/v1/drives").unwrap_err();
        assert!(err.contains("colon"), "{err}");
    }

    #[test]
    fn removing_a_file_that_is_already_gone_is_fine_but_a_missing_drive_is_not() {
        let gone = canned_server(
            404,
            r#"{"error":"Luna can't find that file or folder.","code":"not_found"}"#,
        );
        delete_path(&gone, "t", "a", "x.txt").unwrap();
        let no_drive = canned_server(
            404,
            r#"{"error":"Luna can't find this drive. Make sure it is plugged in.","code":"unknown_drive"}"#,
        );
        let err = delete_path(&no_drive, "t", "a", "x.txt").unwrap_err();
        assert!(err.contains("can't find this drive"), "{err}");
    }

    #[test]
    fn drive_flags_decide_whether_a_drive_can_hold_files() {
        let reason = |v: &str| drive_unavailable(&serde_json::from_str(v).unwrap());
        assert_eq!(reason(r#"{"locked":true}"#).as_deref(), Some("locked"));
        assert_eq!(
            reason(r#"{"formatting":true}"#).as_deref(),
            Some("being erased")
        );
        assert_eq!(
            reason(r#"{"mounted":false}"#).as_deref(),
            Some("not plugged in")
        );
        assert_eq!(
            reason(r#"{"writable":false}"#).as_deref(),
            Some("read only for you")
        );
        assert_eq!(
            reason(r#"{"mounted":true,"locked":false,"writable":true}"#),
            None
        );
        // An older Luna that sends no flags is never held against a drive.
        assert_eq!(reason(r#"{"id":"a","label":"x"}"#), None);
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
        let mut files = walk_remote_files(&base, "t", "d", "Root").unwrap();
        files.sort_by(|a, b| a.0.cmp(&b.0));
        let got: Vec<_> = files
            .iter()
            .map(|(rel, e)| (rel.as_str(), e.size, e.modified, e.private))
            .collect();
        // A size that isn't a number reads as 0, as before the typed parse.
        assert_eq!(got, vec![("A/y.txt", 0, 9, true), ("x.txt", 3, 5, false)]);
    }

    #[test]
    fn walk_remote_files_refuses_a_listing_with_an_unsafe_name() {
        let base = listing_server(vec![(
            "Root",
            r#"[{"name":"a/b","kind":"dir","size":0,"modified":1}]"#,
        )]);
        let err = walk_remote_files(&base, "t", "d", "Root").unwrap_err();
        assert!(err.contains("can't store"), "unexpected error: {err}");
    }

    #[test]
    fn walk_remote_files_until_stops_between_folders() {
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
        let mut asked = 0;
        let got = walk_remote_files_until(&base, "t", "d", "Root", &mut || {
            asked += 1;
            false
        })
        .unwrap();
        assert!(got.is_none());
        assert_eq!(asked, 1);
    }
}

// Owned by task C4.
//! The setup routes for a `.lunamailbak` file.
//!
//! The wizard asks four things: who hosts the address, whether a sign-in works,
//! which folders to keep, and how often to check. [`get_progress`] and
//! [`put_progress`] keep the wizard's step and non-secret draft in the file so
//! a refresh resumes where the person left off; [`finish`] saves the account and
//! clears that record. A typed password is held in the 0600 credential store
//! once the wizard moves past sign-in, the same place a finished backup keeps
//! it, and the Microsoft refresh token is saved as [`microsoft_poll`] gets it.
//!
//! Microsoft's device code is a long secret that only this process polls with,
//! so it lives in a small in-memory map keyed by the file id, never in the file
//! or the credential store. A restart loses it, and the poll answers `expired`
//! so the wizard shows "Get a new code".
//!
//! The routes in [`router`] are merged into the feature's router by
//! `api::mailbak::router`; see `NEEDS.md`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post, put};
use axum::{Extension, Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::AppState;
use crate::access::CAP_EDIT;
use crate::api::mailbak::{OpenedFile, mailbak_error, off_thread, open_file};
use crate::api::response::json_error;
use crate::auth::CurrentUser;
use crate::mailbak::auth::microsoft::{DeviceCode, MicrosoftSignIn, PollResult, xoauth2_string};
use crate::mailbak::auth::password::Credential;
use crate::mailbak::dns::{self, Security};
use crate::mailbak::errors::MailbakError;
use crate::mailbak::imap::client::Client;
use crate::mailbak::imap::tls::TlsPolicy;
use crate::mailbak::imap::wire::Folder;
use crate::mailbak::provider::{self, Provider, SigninMethod};
use crate::mailbak::registry;
use crate::mailbak::store::Settings;
use crate::secrets;

/// The route answer shape both the error string and the code use.
type ApiError = (StatusCode, Json<Value>);

/// Every resolver question gives up after this, so a dead network cannot hold
/// the wizard's "Email address" step for long.
const DNS_TIMEOUT: Duration = Duration::from_secs(5);

/// A mail server that accepts TLS but never answers is still unreachable.
const IMAP_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// The one security value the IMAP client speaks: TLS from the first byte.
const TLS: &str = "tls";

/// The meta key holding the wizard's current step and non-secret draft.
const SETUP_PROGRESS_KEY: &str = "setup_progress";

/// The wizard's steps, in order. The web wizard uses the same names.
const SETUP_STEPS: &[&str] = &["account", "signin", "test", "folders", "schedule", "start"];

/// Ceiling on the non-secret draft a wizard may save. The test answer lists
/// every folder, so a large account needs more than a few lines.
const MAX_SETUP_PROGRESS_BYTES: usize = 1024 * 1024;

/// The setup routes, as `api::mailbak::router` merges them.
pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/mailbak/setup/progress",
            get(get_progress).put(put_progress),
        )
        .route("/api/v1/mailbak/setup/check-address", post(check_address))
        .route("/api/v1/mailbak/setup/test", post(test_server))
        .route(
            "/api/v1/mailbak/setup/microsoft/start",
            post(microsoft_start),
        )
        .route("/api/v1/mailbak/setup/microsoft/poll", post(microsoft_poll))
        .route("/api/v1/mailbak/setup/finish", put(finish))
        .route("/api/v1/mailbak/setup/credentials", put(credentials))
}

/// `drive_id` and `path` name the file, like every route in this feature.
#[derive(Debug, Deserialize)]
struct FileQuery {
    drive_id: String,
    path: String,
}

// ── saved wizard progress ─────────────────────────────────────────────────

fn default_setup_step() -> String {
    "account".to_string()
}

/// The wizard's saved position and non-secret draft. It lives in the backup
/// file's `meta` table, so a refresh or a reopened editor resumes where the
/// person left off.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct SetupProgress {
    #[serde(default = "default_setup_step")]
    current_step: String,
    #[serde(default)]
    step_data: Map<String, Value>,
}

impl Default for SetupProgress {
    fn default() -> Self {
        Self {
            current_step: default_setup_step(),
            step_data: Map::new(),
        }
    }
}

#[derive(Debug, Deserialize)]
struct ProgressBody {
    current_step: String,
    #[serde(default)]
    step_data: Map<String, Value>,
    /// A newly typed password travels beside the draft, never in the file.
    #[serde(default)]
    password: Option<String>,
}

/// `GET /setup/progress` — where the setup wizard stopped and its draft.
async fn get_progress(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || {
        let opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_EDIT)?;
        let progress = saved_progress(&opened)?.unwrap_or_default();
        progress_json(&progress)
    })
    .await
}

/// `PUT /setup/progress` — save the wizard's step and draft after a move.
///
/// The file keeps only the step and non-secret fields. A typed password goes
/// to the 0600 credential store under the backup's file id, the same place a
/// finished setup keeps it, and is cleared when the server it belonged to
/// changes without a new one.
async fn put_progress(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
    Json(body): Json<ProgressBody>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || {
        let mut opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_EDIT)?;
        let progress = write_progress(&state.data_dir, &mut opened, body)?;
        progress_json(&progress)
    })
    .await
}

fn progress_json(progress: &SetupProgress) -> Result<Json<Value>, ApiError> {
    serde_json::to_value(progress)
        .map(Json)
        .map_err(|error| internal("could not read setup progress", error))
}

/// The saved progress, when the file has a readable one. An absent, invalid
/// or unknown-step record starts the wizard at its first step.
fn saved_progress(opened: &OpenedFile) -> Result<Option<SetupProgress>, ApiError> {
    let Some(raw) = opened
        .store
        .meta(SETUP_PROGRESS_KEY)
        .map_err(mailbak_error)?
    else {
        return Ok(None);
    };
    if raw.trim().is_empty() {
        return Ok(None);
    }
    let mut progress: SetupProgress = match serde_json::from_str(&raw) {
        Ok(progress) => progress,
        Err(_) => return Ok(None),
    };
    if !SETUP_STEPS.contains(&progress.current_step.as_str()) {
        return Ok(None);
    }
    progress.step_data.remove("password");
    Ok(Some(progress))
}

/// Save one wizard step and its draft, keeping any secret out of the file.
fn write_progress(
    data_dir: &Path,
    opened: &mut OpenedFile,
    body: ProgressBody,
) -> Result<SetupProgress, ApiError> {
    let current_step = body.current_step.trim().to_string();
    if !SETUP_STEPS.contains(&current_step.as_str()) {
        return Err(bad_request(
            "Setup couldn't go to that step. Refresh the page and try again.",
        ));
    }
    let mut step_data = body.step_data;
    // The password belongs to the credential store, never the backup file.
    step_data.remove("password");
    let progress = SetupProgress {
        current_step,
        step_data,
    };
    let raw = serde_json::to_string(&progress)
        .map_err(|error| internal("could not write setup progress", error))?;
    if raw.len() > MAX_SETUP_PROGRESS_BYTES {
        return Err(bad_request("Setup progress is too large to save."));
    }

    let existing = saved_progress(opened)?;
    let existing_credential = stored_credential(data_dir, opened)?;
    let typed_password = body
        .password
        .as_deref()
        .filter(|password| !password.trim().is_empty());
    if let Some(password) = typed_password {
        let signin = progress
            .step_data
            .get("signin")
            .and_then(Value::as_str)
            .and_then(signin_from)
            .ok_or_else(|| bad_request("Pick a sign-in method."))?;
        if signin == SigninMethod::Microsoft {
            return Err(bad_request(
                "Microsoft sign-in uses a code, not a password.",
            ));
        }
        let file_id = ensure_file_id(opened)?;
        let key = credential_key(opened, &file_id);
        save_credential_at(data_dir, &key, &credential_from_password(signin, password))?;
    } else if existing_credential.is_some() {
        // A password is good only for the address, server and sign-in it was
        // saved for. Changing any of them without typing a new password drops
        // the old secret instead of letting a later test or finish send it to
        // the new server.
        let unchanged = existing.as_ref().is_some_and(|previous| {
            draft_target(&previous.step_data) == draft_target(&progress.step_data)
        });
        if !unchanged {
            let file_id = ensure_file_id(opened)?;
            let key = credential_key(opened, &file_id);
            secrets::remove_mail_credential(data_dir, &key)
                .map_err(|error| internal("could not forget the earlier sign-in", error))?;
        }
    }
    opened
        .store
        .set_setting(SETUP_PROGRESS_KEY, &raw)
        .map_err(mailbak_error)?;
    Ok(progress)
}

// ── check-address ──────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
struct CheckAddressBody {
    address: String,
}

/// `POST /setup/check-address` — who hosts this address, and how to sign in.
async fn check_address(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
    Json(body): Json<CheckAddressBody>,
) -> Result<Json<Value>, ApiError> {
    // The wizard checks as it types, so only a file the person may edit is
    // looked into. The open can wait on a sync's write lock, so it goes to the
    // blocking pool with the DNS lookup.
    let drive_id = file.drive_id.clone();
    let path = file.path.clone();
    off_thread(move || {
        let _ = open_file(&state, &user, &drive_id, &path, CAP_EDIT)?;
        Ok(())
    })
    .await?;
    let (_, domain) = address_parts(&body.address)?;
    let checked = tokio::task::spawn_blocking(move || check_answer(&domain))
        .await
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "The address check stopped before it finished. Try again.",
            )
        })??;
    Ok(Json(checked))
}

/// The `check-address` answer, from the domain's MX records.
fn check_answer(domain: &str) -> Result<Value, ApiError> {
    let mx = dns::lookup_mx(domain, DNS_TIMEOUT).map_err(mailbak_error)?;
    let Some(first) = mx.first() else {
        return Err(mailbak_error(MailbakError::NoMailServers {
            domain: domain.to_string(),
        }));
    };
    let chosen = provider::for_mx_host(&first.host);
    if chosen.unsupported {
        return Err(mailbak_error(MailbakError::ProviderUnsupported));
    }
    let (host, port, security) = server_for(&chosen, domain);
    Ok(json!({
        "domain": domain,
        "provider": chosen.id,
        "provider_name": chosen.name,
        "mx_host": first.host.clone(),
        "signin": chosen.signin.as_str(),
        "server": {
            "host": host,
            "port": port,
            "security": security.as_str(),
        },
        "help": help_for(&chosen, domain),
        "warning": chosen.warning,
    }))
}

/// The server a provider uses. A known provider has one; the generic fallback
/// is a best guess from the domain's own autoconfig file or an `_imaps` SRV
/// record, and `imap.<domain>` when neither exists.
fn server_for(chosen: &Provider, domain: &str) -> (String, u16, Security) {
    if !chosen.imap_host.is_empty() {
        return (
            chosen.imap_host.to_string(),
            chosen.imap_port,
            Security::Tls,
        );
    }
    if let Some(autoconfig) = dns::fetch_autoconfig(domain)
        && autoconfig.security == Security::Tls
    {
        return (autoconfig.host, autoconfig.port, Security::Tls);
    }
    let srv_name = format!("_imaps._tcp.{domain}");
    if let Some(srv) = dns::lookup_srv(&srv_name, DNS_TIMEOUT)
        .into_iter()
        .min_by_key(|srv| srv.priority)
    {
        return (srv.target, srv.port, Security::Tls);
    }
    (format!("imap.{domain}"), 993, Security::Tls)
}

/// The help link the sign-in step shows, or `null` when Outlook needs none.
fn help_for(chosen: &Provider, domain: &str) -> Value {
    if let Some(url) = chosen.help_url {
        json!({ "kind": "vendor", "url": url })
    } else if chosen.id == "outlook" {
        json!({ "kind": null, "url": null })
    } else {
        json!({ "kind": "chatgpt", "url": provider::chatgpt_help(domain) })
    }
}

// ── test ───────────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
struct TestBody {
    address: String,
    #[serde(default)]
    signin: String,
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    host: Option<String>,
    #[serde(default)]
    port: Option<u16>,
    #[serde(default)]
    security: Option<String>,
    #[serde(default)]
    trust_fingerprint: Option<String>,
}

/// Everything the blocking part of a test needs, owned so it can move to a
/// worker thread.
struct TestPlan {
    host: String,
    port: u16,
    /// The address this backup is for, which a Microsoft token must match.
    address: String,
    username: String,
    credential: Credential,
    signin: SigninMethod,
    /// Names the provider's refusal sentence (Fastmail, Yahoo).
    provider_id: &'static str,
    trust_fingerprint: Option<String>,
    /// Only a self-hosted server may pin a certificate. A known provider's
    /// server must pass the normal name check.
    pin_allowed: bool,
    microsoft: Option<MicrosoftSignIn>,
}

/// `POST /setup/test` — reach the server, sign in, and list the folders.
///
/// Testing stores nothing: the password is used and dropped, and a folder
/// count is read with `EXAMINE`, never written to the file.
async fn test_server(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
    Json(body): Json<TestBody>,
) -> Result<Json<Value>, ApiError> {
    let open_state = state.clone();
    let open_user = user.clone();
    let drive_id = file.drive_id.clone();
    let path = file.path.clone();
    let opened =
        off_thread(move || open_file(&open_state, &open_user, &drive_id, &path, CAP_EDIT)).await?;
    // A test that reuses the saved sign-in must also reuse the saved server.
    // The request may not point that secret at another host or certificate.
    // A file the wizard has not finished has no saved server yet, so its
    // draft supplies one below.
    let finished = opened
        .store
        .meta("address")
        .map_err(mailbak_error)?
        .is_some_and(|address| !address.trim().is_empty());
    let typed_password = body
        .password
        .as_deref()
        .is_some_and(|password| !password.trim().is_empty());
    let saved = if typed_password {
        None
    } else {
        saved_target(&state.data_dir, &opened)?
    };
    let address = saved
        .as_ref()
        .map(|saved| saved.address.clone())
        .unwrap_or_else(|| body.address.clone());
    let (_, domain) = address_parts(&address)?;
    check_security(if saved.is_some() {
        Some(TLS)
    } else {
        body.security.as_deref()
    })?;

    let host_for_provider = saved
        .as_ref()
        .map(|saved| saved.host.clone())
        .or_else(|| body.host.clone());
    let provider_domain = domain.clone();
    let chosen = tokio::task::spawn_blocking(move || {
        provider_for_test(&provider_domain, host_for_provider.as_deref())
    })
    .await
    .map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "The address check stopped before it finished. Try again.",
        )
    })?;
    if chosen.unsupported {
        return Err(mailbak_error(MailbakError::ProviderUnsupported));
    }
    let signin = match &saved {
        Some(saved) => saved.signin,
        None => match body.signin.trim() {
            "" => chosen.signin,
            value => signin_from(value).ok_or_else(|| bad_request("Pick a sign-in method."))?,
        },
    };
    let (host, port, username, trust_fingerprint, credential) = if let Some(saved) = saved {
        (
            saved.host,
            saved.port,
            saved.username,
            saved.trust_fingerprint,
            saved.credential,
        )
    } else {
        let host_arg = body.host.clone();
        let host_domain = domain.clone();
        let (host, port) = tokio::task::spawn_blocking(move || {
            host_and_port(host_arg.as_deref(), body.port, &chosen, &host_domain)
        })
        .await
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "The connection test stopped before it finished. Try again.",
            )
        })?;
        let username = saved_username(
            body.username.as_deref(),
            opened.store.meta("username").ok().flatten(),
            &address,
        );
        let incoming_target = credential_target(
            &address,
            chosen.id,
            signin.as_str(),
            &host,
            Some(port),
            body.username.as_deref().unwrap_or(""),
            body.security.as_deref().unwrap_or(""),
            body.trust_fingerprint.as_deref().unwrap_or(""),
        );
        // A Microsoft sign-in has no password to type. The code the person
        // approved in the wizard has already saved a refresh token, so a test
        // in the wizard signs in with that token and the draft's server.
        let credential = match signin {
            SigninMethod::Microsoft => {
                if !finished && saved_wizard_target(&opened)? != Some(incoming_target.clone()) {
                    return Err(bad_request(
                        "Go back and finish the Microsoft sign-in first.",
                    ));
                }
                microsoft_credential(&state.data_dir, &opened, finished, body.password.as_deref())?
            }
            SigninMethod::AppPassword | SigninMethod::Password => {
                let typed = body
                    .password
                    .as_deref()
                    .filter(|password| !password.trim().is_empty());
                if typed.is_some() {
                    typed_credential(signin, typed)?
                } else if !finished {
                    match saved_password_for(&state.data_dir, &opened, &incoming_target)? {
                        Some(credential) => credential,
                        None => return Err(missing_password_error(signin)),
                    }
                } else {
                    return Err(missing_password_error(signin));
                }
            }
        };
        (host, port, username, body.trust_fingerprint, credential)
    };
    let microsoft = match signin {
        SigninMethod::Microsoft => {
            let file_id = opened.file_id().map_err(mailbak_error)?;
            Some(MicrosoftSignIn::new(
                state.data_dir.as_path(),
                credential_key(&opened, &file_id),
            ))
        }
        _ => None,
    };
    let pin_allowed = pin_allowed(chosen.id, &host);
    if trust_fingerprint
        .as_deref()
        .is_some_and(|fingerprint| !fingerprint.trim().is_empty())
        && !pin_allowed
    {
        return Err(bad_request(
            "Luna can't trust a certificate for this mail server. Check that this Luna is online and its date is right.",
        ));
    }

    let plan = TestPlan {
        host,
        port,
        address,
        username,
        credential,
        signin,
        provider_id: chosen.id,
        trust_fingerprint,
        pin_allowed,
        microsoft,
    };
    // The file is not touched while the server is tested, so its connection
    // goes back before the blocking work starts.
    drop(opened);
    let outcome = tokio::task::spawn_blocking(move || run_test(plan))
        .await
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "The connection test stopped before it finished. Try again.",
            )
        })?
        .map_err(TestFailure::into_api_error)?;
    Ok(Json(outcome.into_json()))
}

/// The sentence for a refused Microsoft sign-in. A refusal with a token that
/// names a different account is the common setup mistake: the person approved
/// the code with the wrong Microsoft account, so say that instead of blaming
/// the code.
fn microsoft_refusal(
    error: MailbakError,
    signed_in: Option<String>,
    address: &str,
) -> MailbakError {
    match (error, signed_in) {
        (MailbakError::TokenExpired, Some(signed_in))
            if !signed_in.trim().eq_ignore_ascii_case(address.trim()) =>
        {
            MailbakError::MicrosoftAccountMismatch {
                signed_in,
                address: address.trim().to_string(),
            }
        }
        (error, _) => error,
    }
}

/// The steps the test reached, in order, and the folders it found.
struct TestOutcome {
    steps: Vec<Value>,
    folders: Vec<Value>,
}

impl TestOutcome {
    fn into_json(self) -> Value {
        json!({ "steps": self.steps, "folders": self.folders })
    }
}

/// A failed test: the error the contract sends, plus the steps reached so the
/// wizard can show where it stopped.
struct TestFailure {
    error: MailbakError,
    steps: Vec<Value>,
}

impl TestFailure {
    fn into_api_error(self) -> ApiError {
        let mut body = json!({
            "error": self.error.message(),
            "code": self.error.code(),
            "steps": self.steps,
        });
        if let MailbakError::CertificateNotTrusted {
            fingerprint,
            can_trust,
        } = &self.error
        {
            body["fingerprint"] = json!(fingerprint);
            body["can_trust"] = json!(can_trust);
        }
        // The wizard offers to point the backup at the account that signed in,
        // so it needs the address Microsoft named.
        if let MailbakError::MicrosoftAccountMismatch { signed_in, .. } = &self.error {
            body["signed_in"] = json!(signed_in);
        }
        (self.error.status(), Json(body))
    }
}

/// Connect, sign in, list the folders and read each folder's message count.
fn run_test(plan: TestPlan) -> Result<TestOutcome, TestFailure> {
    let policy = match &plan.trust_fingerprint {
        Some(fingerprint) if !fingerprint.trim().is_empty() => {
            TlsPolicy::PinnedFingerprint(fingerprint.clone())
        }
        _ => TlsPolicy::WebPki,
    };

    let mut steps = Vec::new();
    let mut client = match Client::connect(&plan.host, plan.port, &policy, IMAP_CONNECT_TIMEOUT) {
        Ok(client) => client,
        Err(MailbakError::CertificateNotTrusted { fingerprint, .. }) => {
            return Err(TestFailure {
                error: MailbakError::CertificateNotTrusted {
                    fingerprint,
                    can_trust: plan.pin_allowed,
                },
                steps: vec![step("Reached the server", false)],
            });
        }
        Err(error) => {
            return Err(TestFailure {
                error,
                steps: vec![step("Reached the server", false)],
            });
        }
    };
    steps.push(step("Reached the server", true));

    let (signed_in, signed_in_as) = match plan.signin {
        SigninMethod::Microsoft => match plan.microsoft.as_ref() {
            Some(sign_in) if matches!(&plan.credential, Credential::MicrosoftRefresh(_)) => {
                match sign_in.refresh(plan.credential.secret()) {
                    Ok(access) => {
                        let account = access.account().map(str::to_string);
                        let sasl = xoauth2_string(&plan.username, access.token());
                        (client.authenticate_xoauth2(sasl.as_str()), account)
                    }
                    Err(error) => (Err(error), None),
                }
            }
            _ => (Err(MailbakError::NeedsReconnect), None),
        },
        SigninMethod::AppPassword | SigninMethod::Password => {
            (client.login(&plan.username, plan.credential.secret()), None)
        }
    };
    if let Err(error) = signed_in {
        let error = if plan.signin == SigninMethod::Microsoft {
            microsoft_refusal(error, signed_in_as, &plan.address)
        } else if error == MailbakError::SignInRefused {
            // Fastmail's Basic plan and Yahoo's ordinary password need their
            // own sentence, not the generic one.
            MailbakError::sign_in_refused(plan.provider_id)
        } else {
            error
        };
        steps.push(step("Signed in", false));
        return Err(TestFailure { error, steps });
    }
    steps.push(step("Signed in", true));

    let folders = match client.list() {
        Ok(folders) => folders,
        Err(error) => {
            steps.push(step("Found the folders", false));
            return Err(TestFailure { error, steps });
        }
    };

    let mut items = Vec::new();
    for folder in folders {
        if has_noselect(&folder) {
            continue;
        }
        let count = client
            .examine(&folder.name)
            .map_or(0, |mailbox| mailbox.exists);
        items.push(folder_json(&folder, count));
    }
    steps.push(step(&found_label(items.len()), true));
    client.logout();

    Ok(TestOutcome {
        steps,
        folders: items,
    })
}

/// The saved sign-in and the server it belongs to. Settings may re-test a
/// finished backup without typing the password again; that test must use the
/// server saved in the file, never one supplied in the request.
struct SavedTarget {
    address: String,
    signin: SigninMethod,
    host: String,
    port: u16,
    username: String,
    trust_fingerprint: Option<String>,
    credential: Credential,
}

/// Load the saved sign-in and the server details it was saved for. `None`
/// means there is no finished backup to re-test: either nothing is saved, or
/// the wizard is still running (a Microsoft sign-in saves its refresh token
/// before the wizard's last step saves the address and the server).
fn saved_target(
    data_dir: &std::path::Path,
    opened: &OpenedFile,
) -> Result<Option<SavedTarget>, ApiError> {
    let Some(credential) = stored_credential(data_dir, opened)? else {
        return Ok(None);
    };
    let Some(address) = opened
        .store
        .meta("address")
        .map_err(mailbak_error)?
        .filter(|value| !value.trim().is_empty())
    else {
        // `finish` saves the address first. Without it this file is still in
        // setup, so the wizard's draft, not the file, names the server.
        return Ok(None);
    };
    let signin = opened
        .store
        .meta("signin")
        .map_err(mailbak_error)?
        .and_then(|value| signin_from(&value))
        .ok_or_else(|| mailbak_error(MailbakError::NeedsReconnect))?;
    let host = opened
        .store
        .meta("host")
        .map_err(mailbak_error)?
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| mailbak_error(MailbakError::NeedsReconnect))?;
    let port = opened
        .store
        .meta("port")
        .map_err(mailbak_error)?
        .and_then(|value| value.trim().parse::<u16>().ok())
        .ok_or_else(|| mailbak_error(MailbakError::NeedsReconnect))?;
    if let Some(security) = opened.store.meta("security").map_err(mailbak_error)?
        && !security.trim().eq_ignore_ascii_case(TLS)
    {
        return Err(mailbak_error(MailbakError::NeedsReconnect));
    }
    let username = opened
        .store
        .meta("username")
        .map_err(mailbak_error)?
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| address.clone());
    let trust_fingerprint = opened
        .store
        .meta("cert_fingerprint")
        .map_err(mailbak_error)?
        .filter(|value| !value.trim().is_empty());
    let wrong_kind = match signin {
        SigninMethod::Microsoft => matches!(&credential, Credential::Password(_)),
        SigninMethod::AppPassword | SigninMethod::Password => {
            matches!(&credential, Credential::MicrosoftRefresh(_))
        }
    };
    if wrong_kind {
        return Err(mailbak_error(MailbakError::NeedsReconnect));
    }
    Ok(Some(SavedTarget {
        address,
        signin,
        host,
        port,
        username,
        trust_fingerprint,
        credential,
    }))
}

/// The credential saved for this file, if any. A wizard saves a Microsoft
/// refresh token as soon as the person approves the code, so this answers for
/// a backup that is still being set up too.
fn stored_credential(
    data_dir: &std::path::Path,
    opened: &OpenedFile,
) -> Result<Option<Credential>, ApiError> {
    let Some(file_id) = opened
        .store
        .meta("file_id")
        .map_err(mailbak_error)?
        .filter(|id| !id.trim().is_empty())
    else {
        return Ok(None);
    };
    secrets::load_mail_credential(data_dir, &credential_key(opened, &file_id))
        .map_err(|error| internal("could not read the saved sign-in", error))
}

/// The account and server a wizard's saved password belongs to. A saved
/// password is used only while every field still matches the draft it was
/// saved with.
#[derive(Debug, Clone, PartialEq, Eq)]
struct CredentialTarget {
    address: String,
    signin: String,
    host: String,
    port: u16,
    username: String,
    security: String,
    trust_fingerprint: String,
}

fn map_str(map: &Map<String, Value>, key: &str) -> String {
    map.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string()
}

fn map_port(map: &Map<String, Value>, key: &str) -> Option<u16> {
    match map.get(key)? {
        Value::Number(number) => number.as_u64().and_then(|port| u16::try_from(port).ok()),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    }
}

/// The target the wizard's saved draft belongs to. The `check` answer holds
/// the resolved server a provider check found, so a draft that left the host
/// fields to the provider still has the same target as the test and finish
/// requests that name the provider only.
fn draft_target(data: &Map<String, Value>) -> CredentialTarget {
    let check = data.get("check").and_then(Value::as_object);
    let check_server = check
        .and_then(|check| check.get("server"))
        .and_then(Value::as_object);
    let provider_id = {
        let value = map_str(data, "provider");
        if value.is_empty() {
            check
                .map(|check| map_str(check, "provider"))
                .unwrap_or_default()
        } else {
            value
        }
    };
    let signin = {
        let value = map_str(data, "signin");
        if value.is_empty() {
            check
                .map(|check| map_str(check, "signin"))
                .unwrap_or_default()
        } else {
            value
        }
    };
    let check_host = check_server
        .map(|server| map_str(server, "host"))
        .unwrap_or_default();
    let check_port = check_server.and_then(|server| map_port(server, "port"));
    let check_security = check_server
        .map(|server| map_str(server, "security"))
        .unwrap_or_default();
    let host = {
        let value = map_str(data, "host");
        if value.is_empty() { check_host } else { value }
    };
    let security = {
        let value = map_str(data, "security");
        if value.is_empty() {
            check_security
        } else {
            value
        }
    };
    credential_target(
        &map_str(data, "address"),
        &provider_id,
        &signin,
        &host,
        map_port(data, "port").or(check_port),
        &map_str(data, "username"),
        &security,
        &map_str(data, "trust_fingerprint"),
    )
}

#[allow(clippy::too_many_arguments)]
fn credential_target(
    address: &str,
    provider_id: &str,
    signin: &str,
    host: &str,
    port: Option<u16>,
    username: &str,
    security: &str,
    trust_fingerprint: &str,
) -> CredentialTarget {
    let address = match address_parts(address) {
        Ok((local, domain)) => format!("{local}@{domain}"),
        Err(_) => address.trim().to_ascii_lowercase(),
    };
    let provider = provider::by_id(provider_id.trim());
    let host = {
        let host = host.trim().trim_end_matches('.');
        if host.is_empty() {
            provider
                .map(|provider| provider.imap_host.to_string())
                .unwrap_or_default()
        } else {
            host.to_ascii_lowercase()
        }
    };
    let port = port
        .filter(|port| *port != 0)
        .or_else(|| {
            provider
                .map(|provider| provider.imap_port)
                .filter(|port| *port != 0)
        })
        .unwrap_or(993);
    let username = {
        let username = username.trim();
        if username.is_empty() {
            address.clone()
        } else {
            username.to_string()
        }
    };
    let security = {
        let security = security.trim().to_ascii_lowercase();
        if security.is_empty() {
            TLS.to_string()
        } else {
            security
        }
    };
    CredentialTarget {
        address,
        signin: signin.trim().to_ascii_lowercase(),
        host,
        port,
        username,
        security,
        trust_fingerprint: trust_fingerprint.trim().to_string(),
    }
}

/// The wizard's saved password when its draft belongs to `target`, otherwise
/// `None`.
fn saved_password_for(
    data_dir: &Path,
    opened: &OpenedFile,
    target: &CredentialTarget,
) -> Result<Option<Credential>, ApiError> {
    let Some(progress) = saved_progress(opened)? else {
        return Ok(None);
    };
    if draft_target(&progress.step_data) != *target {
        return Ok(None);
    }
    match stored_credential(data_dir, opened)? {
        Some(credential @ Credential::Password(_)) => Ok(Some(credential)),
        _ => Ok(None),
    }
}

/// The target the wizard's saved draft belongs to, when the file has one.
fn saved_wizard_target(opened: &OpenedFile) -> Result<Option<CredentialTarget>, ApiError> {
    Ok(saved_progress(opened)?.map(|progress| draft_target(&progress.step_data)))
}

fn missing_password_error(signin: SigninMethod) -> ApiError {
    bad_request(match signin {
        SigninMethod::AppPassword => "Enter the app password to test the connection.",
        _ => "Enter the password to test the connection.",
    })
}

/// The credential a test signs in with when the person typed a new password.
/// A finished backup's saved credential goes through [`saved_target`] instead,
/// so this function never reaches into the credential store.
fn typed_credential(signin: SigninMethod, password: Option<&str>) -> Result<Credential, ApiError> {
    let Some(password) = password.filter(|password| !password.trim().is_empty()) else {
        return Err(missing_password_error(signin));
    };
    Ok(credential_from_password(signin, password))
}

/// The credential a Microsoft test signs in with. The person approves a code
/// in the sign-in step, so there is no password to type: the refresh token
/// that approval saved is the only thing a test can use. A wizard that never
/// finished that approval says to go back; a finished backup that lost its
/// token asks to sign in again.
fn microsoft_credential(
    data_dir: &std::path::Path,
    opened: &OpenedFile,
    finished: bool,
    password: Option<&str>,
) -> Result<Credential, ApiError> {
    if password.is_some_and(|password| !password.trim().is_empty()) {
        return Err(bad_request(
            "Microsoft sign-in uses a code, not a password.",
        ));
    }
    match stored_credential(data_dir, opened)? {
        Some(credential @ Credential::MicrosoftRefresh(_)) => Ok(credential),
        _ if finished => Err(mailbak_error(MailbakError::NeedsReconnect)),
        _ => Err(bad_request(
            "Go back and finish the Microsoft sign-in first.",
        )),
    }
}

/// Pinning a certificate is only for a server the owner runs. A known
/// provider's server must pass the normal name check; a failure there is a
/// network or clock problem, not a certificate to trust.
fn pin_allowed(provider_id: &str, host: &str) -> bool {
    let provider_id = provider_id.trim();
    (provider_id.is_empty() || provider_id.eq_ignore_ascii_case("generic"))
        && provider::known_host(host).is_none()
}

/// The provider a test is aimed at. A known server host wins; otherwise the
/// address's MX records decide, so Fastmail on a custom domain still gets
/// Fastmail's refusal sentence. An offline lookup falls back to generic, which
/// only changes the words, not the attempt.
fn provider_for_test(domain: &str, host: Option<&str>) -> Provider {
    if let Some(host) = host {
        let host = host.trim().trim_end_matches('.');
        for id in ["fastmail", "gmail", "icloud", "yahoo", "outlook"] {
            if let Some(chosen) = provider::by_id(id)
                && chosen.imap_host.eq_ignore_ascii_case(host)
            {
                return chosen;
            }
        }
    }
    if let Ok(mx) = dns::lookup_mx(domain, DNS_TIMEOUT)
        && let Some(first) = mx.first()
    {
        return provider::for_mx_host(&first.host);
    }
    provider::by_id("generic").expect("the generic provider is in the table")
}

/// The host and port for a test or a finish. The wizard sends both; the
/// fallback is the provider's own server, or the generic best guess.
fn host_and_port(
    host: Option<&str>,
    port: Option<u16>,
    chosen: &Provider,
    domain: &str,
) -> (String, u16) {
    let (default_host, default_port, _) = server_for(chosen, domain);
    let host = host
        .map(|host| host.trim().trim_end_matches('.').to_string())
        .filter(|host| !host.is_empty())
        .unwrap_or(default_host);
    (host, port.unwrap_or(default_port))
}

// ── Microsoft device-code sign-in ──────────────────────────────────────────

/// The device codes this process is polling, keyed by the backup's drive and
/// path. The long device code itself never leaves this map.
static DEVICE_CODES: OnceLock<Mutex<HashMap<String, DeviceCode>>> = OnceLock::new();

fn device_codes() -> &'static Mutex<HashMap<String, DeviceCode>> {
    DEVICE_CODES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn device_code_key(drive_id: &str, path: &str) -> String {
    format!("{drive_id}\0{path}")
}

/// `POST /setup/microsoft/start` — ask Microsoft for a code to show.
async fn microsoft_start(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || {
        let mut opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_EDIT)?;
        let _file_id = ensure_file_id(&mut opened)?;
        let key = device_code_key(&opened.drive_id, &opened.path);
        drop(opened);
        let code = crate::mailbak::auth::microsoft::start().map_err(mailbak_error)?;
        let body = json!({
            "user_code": code.user_code.clone(),
            "verify_url": code.verify_url.clone(),
            "expires_in": code.expires_in,
            "interval": code.interval,
        });
        let mut codes = device_codes()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // A code is good for fifteen minutes; anything older is dead weight.
        codes.retain(|_, pending| !pending.expired());
        codes.insert(key, code);
        Ok(Json(body))
    })
    .await
}

/// `POST /setup/microsoft/poll` — has the person finished at Microsoft's page?
///
/// `done` means the refresh token is already saved as this backup's credential;
/// `expired` covers both a code Microsoft retired and a Luna that restarted.
async fn microsoft_poll(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || {
        let mut opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_EDIT)?;
        let file_id = ensure_file_id(&mut opened)?;
        let key = credential_key(&opened, &file_id);
        let code_key = device_code_key(&opened.drive_id, &opened.path);
        drop(opened);
        let pending = device_codes()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&code_key)
            .cloned();
        let Some(code) = pending else {
            return Ok(Json(json!({ "status": "expired" })));
        };

        let sign_in = MicrosoftSignIn::new(state.data_dir.as_path(), key);
        let result = sign_in.poll(&code).map_err(mailbak_error)?;
        let status = match result {
            PollResult::Waiting => "waiting",
            PollResult::Done => "done",
            PollResult::Expired => "expired",
            PollResult::Denied => "denied",
        };
        if !matches!(result, PollResult::Waiting) {
            device_codes()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&code_key);
        }
        Ok(Json(json!({ "status": status })))
    })
    .await
}

// ── finish and credentials ─────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
struct FinishBody {
    address: String,
    provider: String,
    signin: String,
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    host: Option<String>,
    #[serde(default)]
    port: Option<u16>,
    #[serde(default)]
    security: Option<String>,
    #[serde(default)]
    trust_fingerprint: Option<String>,
    #[serde(default)]
    folders: Vec<String>,
    #[serde(default = "default_schedule")]
    schedule: String,
    #[serde(default = "default_true")]
    index_search: bool,
    #[serde(default = "default_true")]
    index_ocr: bool,
    #[serde(default = "default_true")]
    index_photos: bool,
}

fn default_schedule() -> String {
    "1h".to_string()
}

fn default_true() -> bool {
    true
}

/// `PUT /setup/finish` — save the account and settings, then make the file a
/// registered backup.
///
/// The first sync is the scheduler's job: the new registry row has no
/// `last_sync_at`, so the next scheduler tick (C2) starts it at once.
async fn finish(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
    Json(body): Json<FinishBody>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || finish_blocking(state, user, file, body)).await
}

fn finish_blocking(
    state: AppState,
    user: CurrentUser,
    file: FileQuery,
    body: FinishBody,
) -> Result<Json<Value>, ApiError> {
    let mut opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_EDIT)?;
    let (address_local, domain) = address_parts(&body.address)?;
    let address = format!("{address_local}@{domain}");
    check_security(body.security.as_deref())?;

    let chosen =
        provider::by_id(&body.provider).ok_or_else(|| bad_request("Choose a mail provider."))?;
    if chosen.unsupported {
        return Err(mailbak_error(MailbakError::ProviderUnsupported));
    }
    let signin = signin_from(&body.signin).ok_or_else(|| bad_request("Pick a sign-in method."))?;
    if body.folders.is_empty() {
        return Err(bad_request("Pick at least one folder to back up."));
    }
    if !registry::SCHEDULES.contains(&body.schedule.as_str()) {
        return Err(bad_request("Pick a backup schedule."));
    }

    let (host, port) = host_and_port(body.host.as_deref(), body.port, &chosen, &domain);
    if body
        .trust_fingerprint
        .as_deref()
        .is_some_and(|fingerprint| !fingerprint.trim().is_empty())
        && !pin_allowed(&body.provider, &host)
    {
        return Err(bad_request(
            "Luna can't trust a certificate for this mail server. Check that this Luna is online and its date is right.",
        ));
    }
    let username = saved_username(
        body.username.as_deref(),
        opened.store.meta("username").ok().flatten(),
        &address,
    );
    let target = credential_target(
        &address,
        chosen.id,
        signin.as_str(),
        &host,
        Some(port),
        body.username.as_deref().unwrap_or(""),
        body.security.as_deref().unwrap_or(""),
        body.trust_fingerprint.as_deref().unwrap_or(""),
    );
    let file_id = ensure_file_id(&mut opened)?;
    save_finish_credential(
        &state,
        &opened,
        &file_id,
        signin,
        body.password.as_deref(),
        &target,
    )?;

    // `finish` is also how someone re-enters a password after `reconnect`, so a
    // clean save clears the old problem and the pause that came with it.
    let created_at = opened
        .store
        .meta("created_at")
        .map_err(mailbak_error)?
        .unwrap_or_else(|| crate::db::now_unix().to_string());
    let settings = Settings {
        folders: body.folders,
        schedule: body.schedule.clone(),
        paused: false,
        index_search: body.index_search,
        index_ocr: body.index_ocr,
        index_photos: body.index_photos,
    };
    opened
        .store
        .set_meta_many(&[
            ("address", address),
            ("provider", chosen.id.to_string()),
            ("signin", signin.as_str().to_string()),
            ("host", host),
            ("port", port.to_string()),
            ("security", TLS.to_string()),
            ("username", username),
            (
                "cert_fingerprint",
                body.trust_fingerprint.unwrap_or_default(),
            ),
            ("created_at", created_at),
            ("last_error_code", String::new()),
            ("last_error_text", String::new()),
        ])
        .map_err(mailbak_error)?;
    opened
        .store
        .save_settings(&settings)
        .map_err(mailbak_error)?;
    // A finished wizard has no progress to resume.
    opened
        .store
        .remove_meta(SETUP_PROGRESS_KEY)
        .map_err(mailbak_error)?;

    register_backup(
        &state,
        &user,
        &file.drive_id,
        &file.path,
        &file_id,
        &settings.schedule,
    );
    Ok(Json(json!({ "ok": true })))
}

/// Save the credential the wizard collected. Microsoft's refresh token was
/// already saved by the poll, so finish only checks that it is there. A
/// password saved with the wizard's progress is reused only while the saved
/// draft's account and server are the ones finishing.
fn save_finish_credential(
    state: &AppState,
    opened: &OpenedFile,
    file_id: &str,
    signin: SigninMethod,
    password: Option<&str>,
    target: &CredentialTarget,
) -> Result<(), ApiError> {
    let key = credential_key(opened, file_id);
    if signin == SigninMethod::Microsoft {
        return match secrets::load_mail_credential(&state.data_dir, &key)
            .map_err(|error| internal("could not read the saved sign-in", error))?
        {
            Some(Credential::MicrosoftRefresh(_)) => Ok(()),
            _ => Err(mailbak_error(MailbakError::NeedsReconnect)),
        };
    }
    if let Some(password) = password.filter(|password| !password.trim().is_empty()) {
        return save_credential_at(
            &state.data_dir,
            &key,
            &credential_from_password(signin, password),
        );
    }
    if saved_password_for(&state.data_dir, opened, target)?.is_some() {
        return Ok(());
    }
    Err(bad_request(match signin {
        SigninMethod::AppPassword => "Enter the app password for this mailbox.",
        _ => "Enter the password for this mailbox.",
    }))
}

#[derive(Debug, Default, Deserialize)]
struct CredentialsBody {
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    host: Option<String>,
    #[serde(default)]
    port: Option<u16>,
    #[serde(default)]
    security: Option<String>,
    #[serde(default)]
    trust_fingerprint: Option<String>,
}

/// Does this request ask to move the saved sign-in to a different server?
///
/// Changing the host, port, username or pinned certificate without typing the
/// password would let anyone who can write a copy of the backup send the saved
/// secret to a server they control. The route refuses that combination.
fn server_details_changed(opened: &OpenedFile, body: &CredentialsBody) -> Result<bool, ApiError> {
    let host = clean(body.host.clone());
    let username = clean(body.username.clone());
    let fingerprint = clean(body.trust_fingerprint.clone());
    let security = body
        .security
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let saved_host = opened.store.meta("host").map_err(mailbak_error)?;
    let saved_username = opened.store.meta("username").map_err(mailbak_error)?;
    let saved_fingerprint = opened
        .store
        .meta("cert_fingerprint")
        .map_err(mailbak_error)?;
    let saved_security = opened.store.meta("security").map_err(mailbak_error)?;
    let saved_port = opened.store.meta("port").map_err(mailbak_error)?;
    Ok(host
        .as_deref()
        .is_some_and(|value| Some(value) != saved_host.as_deref())
        || username
            .as_deref()
            .is_some_and(|value| Some(value) != saved_username.as_deref())
        || fingerprint
            .as_deref()
            .is_some_and(|value| Some(value) != saved_fingerprint.as_deref())
        || security.is_some_and(|value| Some(value) != saved_security.as_deref())
        || body
            .port
            .is_some_and(|port| Some(port.to_string()) != saved_port))
}

/// `PUT /setup/credentials` — replace a lost password, or confirm a Microsoft
/// sign-in that the poll just finished.
///
/// The contract lists `{ "password" }` and `{}`; the server fields are accepted
/// too because Settings' "Edit server details" saves through this route.
async fn credentials(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
    Json(body): Json<CredentialsBody>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || credentials_blocking(state, user, file, body)).await
}

fn credentials_blocking(
    state: AppState,
    user: CurrentUser,
    file: FileQuery,
    body: CredentialsBody,
) -> Result<Json<Value>, ApiError> {
    let mut opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_EDIT)?;
    let address = opened.store.meta("address").map_err(mailbak_error)?;
    let signin = opened.store.meta("signin").map_err(mailbak_error)?;
    let (Some(address), Some(signin)) = (address, signin) else {
        return Err(mailbak_error(MailbakError::NotSetUp));
    };
    if address.trim().is_empty() || signin.trim().is_empty() {
        return Err(mailbak_error(MailbakError::NotSetUp));
    }
    check_security(body.security.as_deref())?;
    if body
        .trust_fingerprint
        .as_deref()
        .is_some_and(|fingerprint| !fingerprint.trim().is_empty())
    {
        let provider_id = opened
            .store
            .meta("provider")
            .map_err(mailbak_error)?
            .unwrap_or_default();
        let host = clean(body.host.clone())
            .or(opened.store.meta("host").map_err(mailbak_error)?)
            .unwrap_or_default();
        if !pin_allowed(&provider_id, &host) {
            return Err(bad_request(
                "Luna can't trust a certificate for this mail server. Check that this Luna is online and its date is right.",
            ));
        }
    }
    let typed_password = body
        .password
        .as_deref()
        .is_some_and(|password| !password.trim().is_empty());
    if !typed_password && server_details_changed(&opened, &body)? {
        return Err(bad_request(
            "Enter the password again to change the server.",
        ));
    }

    let file_id = ensure_file_id(&mut opened)?;
    let key = credential_key(&opened, &file_id);
    if let Some(password) = body.password.as_deref().filter(|p| !p.trim().is_empty()) {
        let credential = match signin.as_str() {
            "microsoft" => {
                return Err(bad_request(
                    "Microsoft sign-in uses a code, not a password.",
                ));
            }
            "app_password" => Credential::app_password(password),
            _ => Credential::password(password),
        };
        save_credential(&state, &key, &credential)?;
    } else if secrets::load_mail_credential(&state.data_dir, &key)
        .map_err(|error| internal("could not read the saved sign-in", error))?
        .is_none()
    {
        return Err(mailbak_error(MailbakError::NeedsReconnect));
    }

    let mut values: Vec<(&str, String)> = vec![
        ("last_error_code", String::new()),
        ("last_error_text", String::new()),
    ];
    if let Some(host) = clean(body.host) {
        values.push(("host", host));
    }
    if let Some(port) = body.port {
        values.push(("port", port.to_string()));
    }
    if let Some(username) = clean(body.username) {
        values.push(("username", username));
    }
    if body.security.is_some() {
        values.push(("security", TLS.to_string()));
    }
    if let Some(fingerprint) = body.trust_fingerprint {
        values.push(("cert_fingerprint", fingerprint));
    }
    opened.store.set_meta_many(&values).map_err(mailbak_error)?;
    Ok(Json(json!({ "ok": true })))
}

/// Add the backup to its drive's registry, where the scheduler finds it.
///
/// Never fails the request: the settings in the file are already saved, and a
/// registry that cannot be written is rebuilt from a drive scan or the next
/// open.
fn register_backup(
    state: &AppState,
    user: &CurrentUser,
    drive_id: &str,
    path: &str,
    file_id: &str,
    schedule: &str,
) {
    let drive_row = {
        let conn = match state.db.lock() {
            Ok(conn) => conn,
            Err(_) => {
                tracing::warn!("could not register an email backup: the drive database is busy");
                return;
            }
        };
        match crate::db::get_drive(&conn, drive_id) {
            Ok(Some(drive)) => drive,
            Ok(None) => return,
            Err(error) => {
                tracing::warn!(error = %error, "could not read the drive for an email backup");
                return;
            }
        }
    };
    if drive_row.mount_point.is_empty()
        || drive_row.state == "missing"
        || drive_row.state == "ejected"
    {
        return;
    }
    let drive = match crate::drives::drive_db::open(std::path::Path::new(&drive_row.mount_point)) {
        Ok(drive) => drive,
        Err(error) => {
            tracing::warn!(error = %error, "could not open a drive to register an email backup");
            return;
        }
    };
    let mut wrote = false;
    match registry::register(&drive, file_id, path, &user.id) {
        Ok(()) => wrote = true,
        Err(error) => tracing::warn!(error = %error, "could not register an email backup"),
    }
    match registry::set_schedule(&drive, path, schedule) {
        Ok(()) => wrote = true,
        Err(error) => tracing::warn!(error = %error, "could not store an email backup's schedule"),
    }
    if registry::set_paused(&drive, path, false).is_ok() {
        wrote = true;
    }
    if wrote {
        crate::drives::ram_cache::note_drive_write(&drive_row.id);
    }
}

// ── small helpers ──────────────────────────────────────────────────────────

/// Split an address into its local part and its lower-case domain.
fn address_parts(address: &str) -> Result<(String, String), ApiError> {
    let trimmed = address.trim();
    let Some((local, domain)) = trimmed.rsplit_once('@') else {
        return Err(bad_request("Enter an email address like name@example.com."));
    };
    let local = local.trim();
    let domain = domain.trim().trim_end_matches('.').to_ascii_lowercase();
    if local.is_empty() || domain.is_empty() || domain.contains(char::is_whitespace) {
        return Err(bad_request("Enter an email address like name@example.com."));
    }
    Ok((local.to_string(), domain))
}

/// The sign-in method a draft string names.
fn signin_from(value: &str) -> Option<SigninMethod> {
    match value.trim() {
        "app_password" => Some(SigninMethod::AppPassword),
        "microsoft" => Some(SigninMethod::Microsoft),
        "password" => Some(SigninMethod::Password),
        _ => None,
    }
}

/// Build the credential for a typed password, keeping app-password spacing
/// rules (`Credential::app_password` drops the display spaces).
fn credential_from_password(signin: SigninMethod, password: &str) -> Credential {
    match signin {
        SigninMethod::AppPassword => Credential::app_password(password),
        _ => Credential::password(password),
    }
}

/// The credential key for one opened backup. A copy at another path has a
/// different key, so it cannot use the original's saved sign-in.
fn credential_key(opened: &OpenedFile, file_id: &str) -> secrets::MailCredentialKey {
    secrets::MailCredentialKey::new(opened.drive_id.as_str(), opened.path.as_str(), file_id)
}

/// Store a credential in the 0600 store for one backup path.
fn save_credential_at(
    data_dir: &Path,
    key: &secrets::MailCredentialKey,
    credential: &Credential,
) -> Result<(), ApiError> {
    secrets::save_mail_credential(data_dir, key, credential)
        .map_err(|error| internal("could not save the sign-in", error))
}

/// Store a credential for one backup path.
fn save_credential(
    state: &AppState,
    key: &secrets::MailCredentialKey,
    credential: &Credential,
) -> Result<(), ApiError> {
    save_credential_at(&state.data_dir, key, credential)
}

/// The backup's file id, created on first use. The id names the credential
/// file and the registry row, so a copy that keeps it shares the sign-in and
/// a restored file asks to sign in again.
fn ensure_file_id(opened: &mut OpenedFile) -> Result<String, ApiError> {
    if let Some(id) = opened
        .store
        .meta("file_id")
        .map_err(mailbak_error)?
        .filter(|id| !id.trim().is_empty())
    {
        return Ok(id);
    }
    let id = uuid::Uuid::new_v4().to_string();
    opened
        .store
        .set_setting("file_id", &id)
        .map_err(mailbak_error)?;
    if opened
        .store
        .meta("created_at")
        .map_err(mailbak_error)?
        .is_none()
    {
        opened
            .store
            .set_setting("created_at", &crate::db::now_unix().to_string())
            .map_err(mailbak_error)?;
    }
    Ok(id)
}

/// The username a server sees: the one typed, the one saved, or the address.
fn saved_username(typed: Option<&str>, saved: Option<String>, address: &str) -> String {
    typed
        .map(str::trim)
        .filter(|username| !username.is_empty())
        .map(str::to_string)
        .or_else(|| saved.filter(|username| !username.trim().is_empty()))
        .unwrap_or_else(|| address.trim().to_string())
}

/// Only TLS from the first byte is implemented by the IMAP client.
fn check_security(security: Option<&str>) -> Result<(), ApiError> {
    match security.map(str::trim).filter(|value| !value.is_empty()) {
        None | Some(TLS) => Ok(()),
        Some(_) => Err(bad_request(
            "Luna can only reach a mail server over TLS, the encrypted connection mail servers use.",
        )),
    }
}

/// A manual provider's folders have no special-use attributes, so the common
/// English names stand in. This only shapes the folder picker; the first sync
/// overwrites the role with whatever the server reports.
fn folder_role(name: &str, attrs: &[String]) -> &'static str {
    for attr in attrs {
        match attr.to_ascii_lowercase().as_str() {
            "\\inbox" => return "inbox",
            "\\sent" | "\\sentmail" => return "sent",
            "\\drafts" | "\\draft" => return "drafts",
            "\\trash" | "\\deleted" | "\\deleteditems" => return "trash",
            "\\junk" | "\\spam" => return "junk",
            "\\archive" | "\\all" | "\\allmail" => return "archive",
            _ => {}
        }
    }
    let lower = name.to_ascii_lowercase();
    let tail = lower.rsplit(['/', '.']).next().unwrap_or(&lower).trim();
    match tail {
        "inbox" => "inbox",
        "sent" | "sent items" | "sent mail" | "sent messages" => "sent",
        "drafts" | "draft" => "drafts",
        "trash" | "deleted items" | "deleted messages" | "bin" => "trash",
        "junk" | "spam" | "junk e-mail" | "bulk mail" => "junk",
        "archive" | "archives" | "all mail" => "archive",
        _ => "other",
    }
}

fn has_noselect(folder: &Folder) -> bool {
    folder
        .attrs
        .iter()
        .any(|attr| attr.eq_ignore_ascii_case("\\Noselect"))
}

fn folder_json(folder: &Folder, count: u32) -> Value {
    json!({
        "name": folder.name.clone(),
        "role": folder_role(&folder.name, &folder.attrs),
        "count": count,
    })
}

fn found_label(count: usize) -> String {
    if count == 1 {
        "Found 1 folder".to_string()
    } else {
        format!("Found {count} folders")
    }
}

fn step(label: &str, ok: bool) -> Value {
    json!({ "label": label, "ok": ok })
}

fn clean(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn bad_request(message: &'static str) -> ApiError {
    json_error(StatusCode::BAD_REQUEST, message)
}

/// A failure with a log detail the person never needs to read.
fn internal(what: &str, error: impl std::fmt::Display) -> ApiError {
    let detail = format!("{what}: {error}");
    tracing::warn!("{detail}");
    mailbak_error(MailbakError::Internal(detail))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chosen_provider(id: &str) -> Provider {
        provider::by_id(id).expect("the provider is in the table")
    }

    #[test]
    fn an_address_splits_into_its_local_part_and_domain() {
        assert_eq!(
            address_parts(" Maria@ChenFamily.Example. ").unwrap(),
            ("Maria".to_string(), "chenfamily.example".to_string())
        );
        let error = address_parts("maria.chenfamily.example").unwrap_err();
        assert_eq!(error.0, StatusCode::BAD_REQUEST);
        assert!(
            error.1.0["error"]
                .as_str()
                .unwrap()
                .contains("name@example.com")
        );
    }

    #[test]
    fn a_domain_with_a_space_is_refused() {
        assert!(address_parts("maria@chen family.example").is_err());
        assert!(address_parts("@example.com").is_err());
        assert!(address_parts("maria@").is_err());
    }

    #[test]
    fn sign_in_names_round_trip_and_unknown_names_are_refused() {
        assert_eq!(signin_from("app_password"), Some(SigninMethod::AppPassword));
        assert_eq!(signin_from("microsoft"), Some(SigninMethod::Microsoft));
        assert_eq!(signin_from(" password "), Some(SigninMethod::Password));
        assert_eq!(signin_from("cookie"), None);
    }

    #[test]
    fn app_passwords_lose_their_display_spaces_but_passwords_keep_them() {
        assert_eq!(
            credential_from_password(SigninMethod::AppPassword, "abcd efgh").secret(),
            "abcdefgh"
        );
        assert_eq!(
            credential_from_password(SigninMethod::Password, "correct horse").secret(),
            "correct horse"
        );
    }

    #[test]
    fn special_use_attributes_win_over_the_folder_name() {
        assert_eq!(folder_role("Anything", &["\\Junk".to_string()]), "junk");
        assert_eq!(folder_role("Archive", &["\\Sent".to_string()]), "sent");
        assert_eq!(folder_role("INBOX", &[]), "inbox");
    }

    #[test]
    fn common_folder_names_get_their_role() {
        let expected = [
            ("Inbox", "inbox"),
            ("Sent Items", "sent"),
            ("Sent Mail", "sent"),
            ("[Gmail]/Sent Mail", "sent"),
            ("Drafts", "drafts"),
            ("Deleted Items", "trash"),
            ("Junk E-mail", "junk"),
            ("Bulk Mail", "junk"),
            ("Archives", "archive"),
            ("Projects", "other"),
            ("", "other"),
        ];
        for (name, role) in expected {
            assert_eq!(folder_role(name, &[]), role, "role for {name}");
        }
    }

    #[test]
    fn folders_that_cannot_be_opened_are_skipped() {
        let folder = Folder {
            name: "[Gmail]".to_string(),
            delimiter: Some('/'),
            attrs: vec!["\\Noselect".to_string()],
        };
        assert!(has_noselect(&folder));
        let folder = Folder {
            name: "Inbox".to_string(),
            delimiter: Some('/'),
            attrs: Vec::new(),
        };
        assert!(!has_noselect(&folder));
    }

    #[test]
    fn the_found_step_is_singular_for_one_folder() {
        assert_eq!(found_label(0), "Found 0 folders");
        assert_eq!(found_label(1), "Found 1 folder");
        assert_eq!(found_label(9), "Found 9 folders");
    }

    #[test]
    fn a_known_provider_uses_its_own_server() {
        assert_eq!(
            server_for(&chosen_provider("fastmail"), "chenfamily.example"),
            ("imap.fastmail.com".to_string(), 993, Security::Tls)
        );
        assert_eq!(
            server_for(&chosen_provider("outlook"), "example.com"),
            ("outlook.office365.com".to_string(), 993, Security::Tls)
        );
    }

    #[test]
    fn only_outlook_has_no_help_link() {
        let outlook = help_for(&chosen_provider("outlook"), "example.com");
        assert_eq!(outlook["kind"], Value::Null);
        assert_eq!(outlook["url"], Value::Null);
        assert_eq!(
            help_for(&chosen_provider("fastmail"), "chenfamily.example")["kind"],
            "vendor"
        );
        let chatgpt = help_for(&chosen_provider("generic"), "chenfamily.example");
        assert_eq!(chatgpt["kind"], "chatgpt");
        assert!(!chatgpt["url"].as_str().unwrap().contains('@'));
    }

    #[test]
    fn every_known_provider_has_a_server_and_a_sign_in() {
        for id in ["fastmail", "gmail", "icloud", "yahoo", "outlook"] {
            let chosen = chosen_provider(id);
            let (host, port, security) = server_for(&chosen, "example.test");
            assert!(!host.trim().is_empty(), "{id} has no server");
            assert_ne!(port, 0, "{id} has no port");
            assert_eq!(security, Security::Tls, "{id} should use TLS");
        }
        assert_eq!(chosen_provider("generic").signin, SigninMethod::Password);
    }

    #[test]
    fn only_tls_is_accepted() {
        assert!(check_security(None).is_ok());
        assert!(check_security(Some("")).is_ok());
        assert!(check_security(Some("tls")).is_ok());
        for other in ["starttls", "none", "plain"] {
            let error = check_security(Some(other)).unwrap_err();
            assert_eq!(error.0, StatusCode::BAD_REQUEST);
        }
    }

    #[test]
    fn an_unreachable_test_reports_the_step_it_reached() {
        let failure = TestFailure {
            error: MailbakError::CannotReachServer {
                host: "imap.example".to_string(),
            },
            steps: vec![step("Reached the server", false)],
        };
        let (status, body) = failure.into_api_error();
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert_eq!(body.0["code"], "cannot_reach_server");
        assert_eq!(body.0["steps"][0]["ok"], false);
        assert_eq!(
            body.0["error"],
            "Could not reach imap.example. Check the server address and port, and that this Luna is online."
        );
    }

    #[test]
    fn only_a_custom_server_may_pin_a_certificate() {
        assert!(pin_allowed("generic", "mail.example.com"));
        assert!(pin_allowed("", "mail.example.com"));
        assert!(!pin_allowed("gmail", "imap.gmail.com"));
        assert!(!pin_allowed("generic", "imap.gmail.com"));
        assert!(!pin_allowed("fastmail", "imap.fastmail.com"));
        assert!(!pin_allowed("outlook", "outlook.office365.com"));
    }

    #[test]
    fn an_untrusted_certificate_carries_its_fingerprint() {
        let failure = TestFailure {
            error: MailbakError::CertificateNotTrusted {
                fingerprint: "4F:A1:9C:E2".to_string(),
                can_trust: true,
            },
            steps: vec![step("Reached the server", false)],
        };
        let (status, body) = failure.into_api_error();
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert_eq!(body.0["code"], "certificate_not_trusted");
        assert_eq!(body.0["fingerprint"], "4F:A1:9C:E2");
        assert_eq!(body.0["can_trust"], true);
    }

    #[test]
    fn an_account_mismatch_carries_the_signed_in_address() {
        let failure = TestFailure {
            error: MailbakError::MicrosoftAccountMismatch {
                signed_in: "other@outlook.example".to_string(),
                address: "maria@outlook.example".to_string(),
            },
            steps: vec![step("Reached the server", true), step("Signed in", false)],
        };
        let (status, body) = failure.into_api_error();
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(body.0["code"], "microsoft_account_mismatch");
        assert_eq!(body.0["signed_in"], "other@outlook.example");
        assert!(
            body.0["error"]
                .as_str()
                .unwrap()
                .contains("maria@outlook.example")
        );
    }

    #[test]
    fn a_saved_sign_in_uses_only_the_server_saved_with_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("maria.lunamailbak");
        let mut store = crate::mailbak::store::Store::open(&path).unwrap();
        store
            .set_meta_many(&[
                ("file_id", "c6-saved-file".to_string()),
                ("address", "maria@fastmail.example".to_string()),
                ("signin", "app_password".to_string()),
                ("host", "imap.fastmail.example".to_string()),
                ("port", "993".to_string()),
                ("security", "tls".to_string()),
                ("username", "maria@fastmail.example".to_string()),
            ])
            .unwrap();
        let key =
            crate::secrets::MailCredentialKey::new("drive-1", "maria.lunamailbak", "c6-saved-file");
        crate::secrets::save_mail_credential(dir.path(), &key, &Credential::app_password("secret"))
            .unwrap();
        let opened = OpenedFile {
            abs_path: path.clone(),
            drive_id: "drive-1".to_string(),
            path: "maria.lunamailbak".to_string(),
            rel: "maria.lunamailbak".to_string(),
            store,
            can_edit: true,
            initial_changes: 0,
        };

        let target = saved_target(dir.path(), &opened).unwrap().unwrap();
        assert_eq!(target.host, "imap.fastmail.example");
        assert_eq!(target.port, 993);
        assert_eq!(target.username, "maria@fastmail.example");

        let redirect = CredentialsBody {
            password: None,
            username: None,
            host: Some("imap.attacker.example".to_string()),
            port: None,
            security: None,
            trust_fingerprint: None,
        };
        assert!(server_details_changed(&opened, &redirect).unwrap());

        let unchanged = CredentialsBody {
            password: None,
            username: None,
            host: Some("imap.fastmail.example".to_string()),
            port: Some(993),
            security: Some("tls".to_string()),
            trust_fingerprint: None,
        };
        assert!(!server_details_changed(&opened, &unchanged).unwrap());
    }

    /// One opened backup with no credential saved yet.
    fn wizard_file_without_credential(dir: &std::path::Path) -> OpenedFile {
        let path = dir.join("maria.lunamailbak");
        let mut store = crate::mailbak::store::Store::open(&path).unwrap();
        store
            .set_meta_many(&[
                ("file_id", "c6-progress-file".to_string()),
                ("created_at", "1".to_string()),
            ])
            .unwrap();
        OpenedFile {
            abs_path: path,
            drive_id: "drive-1".to_string(),
            path: "maria.lunamailbak".to_string(),
            rel: "maria.lunamailbak".to_string(),
            store,
            can_edit: true,
            initial_changes: 0,
        }
    }

    /// One opened backup with a credential saved under its file id.
    fn wizard_file(dir: &std::path::Path, credential: Credential) -> OpenedFile {
        let path = dir.join("maria.lunamailbak");
        let mut store = crate::mailbak::store::Store::open(&path).unwrap();
        store
            .set_meta_many(&[
                ("file_id", "c6-wizard-file".to_string()),
                ("created_at", "1".to_string()),
            ])
            .unwrap();
        let key = crate::secrets::MailCredentialKey::new(
            "drive-1",
            "maria.lunamailbak",
            "c6-wizard-file",
        );
        crate::secrets::save_mail_credential(dir, &key, &credential).unwrap();
        OpenedFile {
            abs_path: path,
            drive_id: "drive-1".to_string(),
            path: "maria.lunamailbak".to_string(),
            rel: "maria.lunamailbak".to_string(),
            store,
            can_edit: true,
            initial_changes: 0,
        }
    }

    #[test]
    fn progress_saves_the_draft_without_the_password_and_restores_it() {
        let dir = tempfile::tempdir().unwrap();
        let mut opened = wizard_file_without_credential(dir.path());
        let draft = serde_json::json!({
            "address": "maria@chenfamily.example",
            "provider": "generic",
            "signin": "app_password",
            "password": "in-the-draft",
            "host": "imap.chenfamily.example",
            "port": 993,
            "security": "tls",
            "username": "maria@chenfamily.example",
            "check": {
                "provider": "generic",
                "signin": "app_password",
                "server": { "host": "imap.chenfamily.example", "port": 993, "security": "tls" }
            },
            "folders": ["Inbox"],
            "schedule": "6h"
        });
        let saved = write_progress(
            dir.path(),
            &mut opened,
            ProgressBody {
                current_step: "signin".to_string(),
                step_data: draft.as_object().unwrap().clone(),
                password: Some("abcd efgh".to_string()),
            },
        )
        .unwrap();
        assert_eq!(saved.current_step, "signin");
        assert!(!saved.step_data.contains_key("password"));
        assert_eq!(saved.step_data["address"], "maria@chenfamily.example");
        assert_eq!(saved.step_data["schedule"], "6h");

        let raw = opened
            .store
            .meta(SETUP_PROGRESS_KEY)
            .unwrap()
            .expect("progress is saved in the file");
        assert!(!raw.contains("in-the-draft"));
        assert!(!raw.contains("abcd efgh"));
        assert!(!raw.contains("abcd"));
        let loaded = saved_progress(&opened).unwrap().unwrap();
        assert_eq!(loaded, saved);

        let key = crate::secrets::MailCredentialKey::new(
            "drive-1",
            "maria.lunamailbak",
            "c6-progress-file",
        );
        let credential = crate::secrets::load_mail_credential(dir.path(), &key)
            .unwrap()
            .expect("the password went to the credential store");
        assert_eq!(credential.secret(), "abcdefgh");
    }

    #[test]
    fn changing_the_server_without_a_password_forgets_the_saved_one() {
        let dir = tempfile::tempdir().unwrap();
        let mut opened = wizard_file_without_credential(dir.path());
        let draft = serde_json::json!({
            "address": "maria@chenfamily.example",
            "provider": "generic",
            "signin": "app_password",
            "host": "imap.chenfamily.example",
            "port": 993,
            "username": "maria@chenfamily.example",
            "check": {
                "provider": "generic",
                "signin": "app_password",
                "server": { "host": "imap.chenfamily.example", "port": 993, "security": "tls" }
            }
        });
        write_progress(
            dir.path(),
            &mut opened,
            ProgressBody {
                current_step: "test".to_string(),
                step_data: draft.as_object().unwrap().clone(),
                password: Some("secret".to_string()),
            },
        )
        .unwrap();
        let key = crate::secrets::MailCredentialKey::new(
            "drive-1",
            "maria.lunamailbak",
            "c6-progress-file",
        );
        assert!(
            crate::secrets::load_mail_credential(dir.path(), &key)
                .unwrap()
                .is_some()
        );

        // The same account and server keep the saved password.
        write_progress(
            dir.path(),
            &mut opened,
            ProgressBody {
                current_step: "folders".to_string(),
                step_data: draft.as_object().unwrap().clone(),
                password: None,
            },
        )
        .unwrap();
        assert!(
            crate::secrets::load_mail_credential(dir.path(), &key)
                .unwrap()
                .is_some()
        );

        let mut moved = draft.as_object().unwrap().clone();
        moved.insert("host".into(), serde_json::json!("imap.attacker.example"));
        write_progress(
            dir.path(),
            &mut opened,
            ProgressBody {
                current_step: "folders".to_string(),
                step_data: moved,
                password: None,
            },
        )
        .unwrap();
        assert!(
            crate::secrets::load_mail_credential(dir.path(), &key)
                .unwrap()
                .is_none(),
            "a changed server without a new password must not inherit the old one"
        );
    }

    #[test]
    fn a_saved_wizard_password_is_used_only_for_its_own_target() {
        let dir = tempfile::tempdir().unwrap();
        let mut opened = wizard_file_without_credential(dir.path());
        let draft = serde_json::json!({
            "address": "maria@chenfamily.example",
            "provider": "generic",
            "signin": "password",
            "host": "imap.chenfamily.example",
            "port": 993,
            "username": "maria@chenfamily.example",
            "check": {
                "provider": "generic",
                "signin": "password",
                "server": { "host": "imap.chenfamily.example", "port": 993, "security": "tls" }
            }
        });
        let saved = write_progress(
            dir.path(),
            &mut opened,
            ProgressBody {
                current_step: "start".to_string(),
                step_data: draft.as_object().unwrap().clone(),
                password: Some("correct horse".to_string()),
            },
        )
        .unwrap();
        let same = credential_target(
            "maria@chenfamily.example",
            "generic",
            "password",
            "imap.chenfamily.example",
            Some(993),
            "maria@chenfamily.example",
            "tls",
            "",
        );
        assert_eq!(draft_target(&saved.step_data), same);
        assert!(
            saved_password_for(dir.path(), &opened, &same)
                .unwrap()
                .is_some()
        );

        let changed = credential_target(
            "maria@chenfamily.example",
            "generic",
            "password",
            "imap.attacker.example",
            Some(993),
            "maria@chenfamily.example",
            "tls",
            "",
        );
        assert!(
            saved_password_for(dir.path(), &opened, &changed)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn progress_refuses_an_unknown_step() {
        let dir = tempfile::tempdir().unwrap();
        let mut opened = wizard_file_without_credential(dir.path());
        let error = write_progress(
            dir.path(),
            &mut opened,
            ProgressBody {
                current_step: "finished".to_string(),
                step_data: serde_json::Map::new(),
                password: None,
            },
        )
        .unwrap_err();
        assert_eq!(error.0, StatusCode::BAD_REQUEST);
        assert!(saved_progress(&opened).unwrap().is_none());
    }

    #[test]
    fn a_wizard_that_has_not_finished_has_no_saved_server_to_reuse() {
        let dir = tempfile::tempdir().unwrap();
        // The Microsoft sign-in saves its refresh token in the step before the
        // test, while the wizard still holds the address and server.
        let opened = wizard_file(dir.path(), Credential::microsoft_refresh("token"));
        assert!(saved_target(dir.path(), &opened).unwrap().is_none());
    }

    #[test]
    fn a_microsoft_test_uses_the_token_the_wizard_saved() {
        let dir = tempfile::tempdir().unwrap();
        let opened = wizard_file(dir.path(), Credential::microsoft_refresh("token"));
        let credential = microsoft_credential(dir.path(), &opened, false, None).unwrap();
        assert_eq!(credential.secret(), "token");
    }

    #[test]
    fn a_microsoft_test_says_to_finish_the_sign_in_when_there_is_no_token() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("maria.lunamailbak");
        let mut store = crate::mailbak::store::Store::open(&path).unwrap();
        store
            .set_meta_many(&[("file_id", "c6-wizard-file".to_string())])
            .unwrap();
        let opened = OpenedFile {
            abs_path: path,
            drive_id: "drive-1".to_string(),
            path: "maria.lunamailbak".to_string(),
            rel: "maria.lunamailbak".to_string(),
            store,
            can_edit: true,
            initial_changes: 0,
        };

        let Err((status, body)) = microsoft_credential(dir.path(), &opened, false, None) else {
            panic!("a wizard with no approved code has no Microsoft sign-in to test");
        };
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(
            body.0["error"],
            "Go back and finish the Microsoft sign-in first."
        );
    }

    #[test]
    fn a_typed_password_is_not_part_of_a_microsoft_test() {
        let dir = tempfile::tempdir().unwrap();
        let opened = wizard_file(dir.path(), Credential::microsoft_refresh("token"));
        let Err((status, body)) = microsoft_credential(dir.path(), &opened, false, Some("secret"))
        else {
            panic!("a Microsoft test takes no password");
        };
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(
            body.0["error"],
            "Microsoft sign-in uses a code, not a password."
        );
    }

    #[test]
    fn a_microsoft_refusal_names_the_account_when_it_is_the_wrong_one() {
        let error = microsoft_refusal(
            MailbakError::TokenExpired,
            Some("other@outlook.example".into()),
            "maria@outlook.example",
        );
        assert!(matches!(
            error,
            MailbakError::MicrosoftAccountMismatch { .. }
        ));
        assert_eq!(error.code(), "microsoft_account_mismatch");

        // The same account in other capitals is the code's fault, not the
        // person's, so the old sentence stands.
        assert_eq!(
            microsoft_refusal(
                MailbakError::TokenExpired,
                Some("Maria@Outlook.Example".into()),
                "maria@outlook.example",
            ),
            MailbakError::TokenExpired
        );
        // A token that names no account cannot prove a mismatch.
        assert_eq!(
            microsoft_refusal(MailbakError::TokenExpired, None, "maria@outlook.example"),
            MailbakError::TokenExpired
        );
        // A Microsoft outage is never rewritten as the person's mistake.
        assert_eq!(
            microsoft_refusal(
                MailbakError::CannotReachServer {
                    host: "login.microsoftonline.com".into()
                },
                Some("other@outlook.example".into()),
                "maria@outlook.example",
            ),
            MailbakError::CannotReachServer {
                host: "login.microsoftonline.com".into()
            }
        );
    }

    #[test]
    fn a_finished_backup_without_its_microsoft_token_asks_to_sign_in_again() {
        let dir = tempfile::tempdir().unwrap();
        // A finished backup keeps its address; only its credential went away.
        let mut opened = wizard_file(dir.path(), Credential::microsoft_refresh("token"));
        opened
            .store
            .set_meta_many(&[("address", "maria@outlook.example".to_string())])
            .unwrap();
        crate::secrets::remove_mail_credential(
            dir.path(),
            &crate::secrets::MailCredentialKey::new(
                "drive-1",
                "maria.lunamailbak",
                "c6-wizard-file",
            ),
        )
        .unwrap();

        let Err((status, body)) = microsoft_credential(dir.path(), &opened, true, None) else {
            panic!("a finished backup with no token has nothing to test");
        };
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body.0["code"], "needs_reconnect");
    }
}

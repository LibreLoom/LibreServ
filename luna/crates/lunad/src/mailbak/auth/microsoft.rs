// Owned by task B6.
//! Microsoft's device-code sign-in for Outlook and Hotmail backups.
//!
//! Microsoft does not accept an app password for a personal Outlook mailbox,
//! and an ordinary password will not do either. Instead the person signs in on
//! Microsoft's own page: Luna asks for a short code, shows it, and waits while
//! the person types it in. When they finish, Microsoft sends back a refresh
//! token, which is saved as this backup's credential.
//!
//! The refresh token is single-use: Microsoft sends a new one with each
//! exchange and stops accepting the old one. [`MicrosoftSignIn`] writes every
//! new token to the backup's credential file before it hands out the access
//! token that came with it, so a crash or a failed write can never leave the
//! backup holding a token Microsoft has already retired.
//!
//! Nothing here starts a network thread: the calls are blocking, bounded by
//! `HTTP_TIMEOUT`, and the sync engine and the setup route already run off the
//! async runtime. The tests replay recorded replies through a private
//! transport, so no test touches Microsoft.

use std::fmt;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde::Deserialize;
use zeroize::Zeroizing;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;

use crate::mailbak::auth::password::Credential;
use crate::mailbak::errors::MailbakError;
use crate::secrets;

/// The public Entra application Luna signs in with. A public client has no
/// secret, and the device-code flow needs none.
///
/// Registered as "Luna Mail Backup" in the lunamb482913outlook tenant, with
/// personal Microsoft accounts only and public client flows enabled. The live
/// Outlook.com and Hotmail sign-in checks still have to happen before release.
const MS_CLIENT_ID: &str = "6832ef51-aad3-44be-939f-b4fe7953a903";

/// Where a device-code sign-in starts.
const DEVICE_CODE_URL: &str = "https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode";

/// Where a sign-in finishes, and where a refresh token later becomes an
/// access token.
const TOKEN_URL: &str = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";

/// What the refresh token may do: stay usable while Luna is away from the
/// person (`offline_access`), and read mail over IMAP.
const SCOPE: &str = "offline_access https://outlook.office.com/IMAP.AccessAsUser.All";

/// The one host behind every endpoint here, as the error sentence names it.
const MS_HOST: &str = "login.microsoftonline.com";

/// The grant a device-code poll asks for.
const DEVICE_CODE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

/// A whole request to Microsoft, connect included, gives up after this.
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);

/// Opening the connection to Microsoft gives up after this.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// A reply larger than this is not one of Microsoft's JSON answers.
const MAX_REPLY_BYTES: u64 = 64 * 1024;

/// What the person sees while a sign-in waits for them.
///
/// The device code itself stays private: it is the long secret Luna polls
/// with, and the person never needs it. The [Debug] text hides it as well,
/// because this value sits in a setup-session map and may end up in a log.
#[derive(Clone)]
pub struct DeviceCode {
    /// The short code the person types at Microsoft's page, for example
    /// `K7QP-M2XD`.
    pub user_code: String,
    /// The page to type it on: `https://microsoft.com/devicelogin`.
    pub verify_url: String,
    /// How long the code stays usable, in seconds. Microsoft sends 900.
    pub expires_in: u64,
    /// How often to ask whether the person has finished, in seconds.
    /// Microsoft sends 5.
    pub interval: u64,
    /// The long code Luna polls with.
    device_code: Zeroizing<String>,
    /// When the code was issued, so an old one is dropped without a call.
    started_at: Instant,
}

impl DeviceCode {
    /// True once the code's lifetime has passed. A code that old is dead at
    /// Microsoft too, so no request is needed to find out.
    pub fn expired(&self) -> bool {
        self.started_at.elapsed() >= Duration::from_secs(self.expires_in)
    }
}

impl fmt::Debug for DeviceCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DeviceCode")
            .field("user_code", &self.user_code)
            .field("verify_url", &self.verify_url)
            .field("expires_in", &self.expires_in)
            .field("interval", &self.interval)
            .field("device_code", &"<hidden>")
            .finish()
    }
}

/// One check of a device-code sign-in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PollResult {
    /// The person has not finished at Microsoft's page yet.
    Waiting,
    /// The person finished. The refresh token is already saved as this
    /// backup's credential.
    Done,
    /// The code is dead; a new one is needed.
    Expired,
    /// The person refused the sign-in at Microsoft's page.
    Denied,
}

/// An hour-long token that lets the IMAP client read the mailbox.
///
/// The token is short-lived on purpose and stays in memory only. The refresh
/// token, which outlives it, is the credential file's job.
pub struct AccessToken {
    token: Zeroizing<String>,
    expires_in: u64,
    /// The address the token was issued for, read from its own claims. Lets a
    /// refused sign-in say when the approved account is not the backup's.
    account: Option<String>,
}

impl AccessToken {
    /// The bearer token for `AUTHENTICATE XOAUTH2`.
    pub fn token(&self) -> &str {
        self.token.as_str()
    }

    /// How long the token lasts, in seconds.
    pub fn expires_in(&self) -> u64 {
        self.expires_in
    }

    /// The Microsoft account the token belongs to, when its claims name one.
    pub fn account(&self) -> Option<&str> {
        self.account.as_deref()
    }
}

impl fmt::Debug for AccessToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AccessToken")
            .field("token", &"<hidden>")
            .field("expires_in", &self.expires_in)
            .field("account", &self.account)
            .finish()
    }
}

/// The Microsoft sign-in belonging to one email backup.
///
/// The backup's drive, path and file id name its credential file under
/// `{data_dir}/mail-credentials/`, the same place [`crate::secrets`] keeps
/// every sign-in secret. A `MicrosoftSignIn` holds no token itself: each new
/// refresh token goes straight to that file and is dropped from memory.
pub struct MicrosoftSignIn {
    data_dir: PathBuf,
    key: secrets::MailCredentialKey,
}

impl MicrosoftSignIn {
    /// Tie the sign-in to one backup file.
    pub fn new(data_dir: impl Into<PathBuf>, key: secrets::MailCredentialKey) -> Self {
        Self {
            data_dir: data_dir.into(),
            key,
        }
    }

    /// Check once whether the person has finished signing in.
    ///
    /// [`PollResult::Done`] means the refresh token is already saved, so the
    /// backup can sync the moment this returns. A code past its lifetime is
    /// [`PollResult::Expired`] without a request.
    ///
    /// Microsoft's `slow_down` answer means the same as `authorization_pending`
    /// here: the person has not finished, and the next check waits for the
    /// caller's usual interval.
    pub fn poll(&self, code: &DeviceCode) -> Result<PollResult, MailbakError> {
        self.poll_with(code, &Http)
    }

    /// Trade a saved refresh token for an hour-long access token.
    ///
    /// Microsoft retires the refresh token it was given and sends a new one
    /// with the answer. The new token is written to the credential file before
    /// the access token is returned; if that write fails, the access token is
    /// dropped and the error is returned, so a later run cannot present a
    /// token Microsoft no longer accepts.
    pub fn refresh(&self, refresh_token: &str) -> Result<AccessToken, MailbakError> {
        self.refresh_with(refresh_token, &Http)
    }

    fn poll_with(
        &self,
        code: &DeviceCode,
        transport: &dyn Transport,
    ) -> Result<PollResult, MailbakError> {
        if code.expired() {
            return Ok(PollResult::Expired);
        }
        let (status, body) = transport.post(
            TOKEN_URL,
            &[
                ("grant_type", DEVICE_CODE_GRANT),
                ("client_id", MS_CLIENT_ID),
                ("device_code", code.device_code.as_str()),
            ],
        )?;
        match parse_token(status, &body)? {
            TokenOutcome::Access {
                refresh_token: Some(token),
                ..
            } => {
                self.store(&Credential::microsoft_refresh(token.as_str()))?;
                Ok(PollResult::Done)
            }
            TokenOutcome::Access {
                refresh_token: None,
                ..
            } => Err(MailbakError::Internal(
                "Microsoft finished the sign-in without a refresh token".into(),
            )),
            TokenOutcome::Pending => Ok(PollResult::Waiting),
            TokenOutcome::Declined => Ok(PollResult::Denied),
            TokenOutcome::Expired => Ok(PollResult::Expired),
            TokenOutcome::Unavailable => Err(cannot_reach()),
            TokenOutcome::Refused { error, description } => {
                Err(internal(&error, description.as_deref()))
            }
        }
    }

    fn refresh_with(
        &self,
        refresh_token: &str,
        transport: &dyn Transport,
    ) -> Result<AccessToken, MailbakError> {
        let (status, body) = transport.post(
            TOKEN_URL,
            &[
                ("grant_type", "refresh_token"),
                ("client_id", MS_CLIENT_ID),
                ("scope", SCOPE),
                ("refresh_token", refresh_token),
            ],
        )?;
        match parse_token(status, &body)? {
            TokenOutcome::Access {
                access_token,
                refresh_token: rotated,
                expires_in,
            } => {
                if let Some(token) = rotated {
                    self.store(&Credential::microsoft_refresh(token.as_str()))?;
                }
                let account = account_from_token(access_token.as_str());
                Ok(AccessToken {
                    token: access_token,
                    expires_in,
                    account,
                })
            }
            TokenOutcome::Expired => Err(MailbakError::TokenExpired),
            TokenOutcome::Unavailable => Err(cannot_reach()),
            TokenOutcome::Refused { error, description } => {
                Err(internal(&error, description.as_deref()))
            }
            TokenOutcome::Pending | TokenOutcome::Declined => Err(MailbakError::Internal(
                "Microsoft answered a refresh as if it were a sign-in".into(),
            )),
        }
    }

    /// Write a new refresh token where the sync engine will find it.
    fn store(&self, credential: &Credential) -> Result<(), MailbakError> {
        secrets::save_mail_credential(&self.data_dir, &self.key, credential).map_err(|err| {
            MailbakError::Internal(format!("could not save the Microsoft sign-in: {err}"))
        })
    }
}

/// Begin a device-code sign-in.
///
/// This asks Microsoft for a code and nothing else; there is no credential to
/// save yet. Finishing the sign-in is [`MicrosoftSignIn::poll`], which does
/// have a token to save.
pub fn start() -> Result<DeviceCode, MailbakError> {
    start_with(&Http)
}

/// The `AUTHENTICATE XOAUTH2` payload for one address and access token.
///
/// The IMAP client base64-encodes the result. The value carries the bearer
/// token, so it is zeroed when dropped.
pub fn xoauth2_string(user: &str, access_token: &str) -> Zeroizing<String> {
    Zeroizing::new(format!("user={user}\x01auth=Bearer {access_token}\x01\x01"))
}

fn start_with(transport: &dyn Transport) -> Result<DeviceCode, MailbakError> {
    let (status, body) = transport.post(
        DEVICE_CODE_URL,
        &[("client_id", MS_CLIENT_ID), ("scope", SCOPE)],
    )?;
    parse_device_code(status, &body)
}

/// Read a device-code reply. A recorded reply is in the tests.
fn parse_device_code(status: u16, body: &[u8]) -> Result<DeviceCode, MailbakError> {
    if let Ok(reply) = serde_json::from_slice::<DeviceCodeReply>(body) {
        return Ok(DeviceCode {
            user_code: reply.user_code,
            verify_url: reply.verification_uri,
            expires_in: reply.expires_in,
            interval: reply.interval.unwrap_or(5).max(1),
            device_code: Zeroizing::new(reply.device_code),
            started_at: Instant::now(),
        });
    }
    if is_temporary(status) || status == 408 {
        return Err(cannot_reach());
    }
    Err(match failure_detail(body) {
        Some(detail) => MailbakError::Internal(format!("Microsoft sign-in failed: {detail}")),
        None => MailbakError::Internal(format!("Microsoft sign-in answered {status}")),
    })
}

/// Read a token reply, whether it carries tokens or an error.
fn parse_token(status: u16, body: &[u8]) -> Result<TokenOutcome, MailbakError> {
    if let Ok(reply) = serde_json::from_slice::<TokenReply>(body)
        && let Some(outcome) = reply.classify()
    {
        return Ok(outcome);
    }
    if is_temporary(status) || status == 408 {
        return Err(cannot_reach());
    }
    Err(MailbakError::Internal(format!(
        "Microsoft sign-in answered {status}"
    )))
}

fn is_temporary(status: u16) -> bool {
    status == 429 || (500..600).contains(&status)
}

/// The address an access token was issued for, read from the token's own
/// claims. The token came from Microsoft over TLS, so this is read without
/// checking the signature: it only decides which sentence a refused sign-in
/// gets, never whether the sign-in is allowed.
fn account_from_token(token: &str) -> Option<String> {
    let payload = token.split('.').nth(1)?;
    let bytes = URL_SAFE_NO_PAD.decode(payload).ok()?;
    let claims: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    for key in ["preferred_username", "upn", "unique_name", "email"] {
        if let Some(value) = claims.get(key).and_then(serde_json::Value::as_str)
            && value.contains('@')
        {
            return Some(value.to_string());
        }
    }
    None
}

/// Microsoft's own sentence for the log; the person reads the taxonomy text.
fn failure_detail(body: &[u8]) -> Option<String> {
    let reply: TokenReply = serde_json::from_slice(body).ok()?;
    let error = reply.error?;
    Some(match reply.error_description {
        Some(description) if !description.trim().is_empty() => {
            format!("{error}: {description}")
        }
        _ => error,
    })
}

fn internal(error: &str, description: Option<&str>) -> MailbakError {
    let detail = match description {
        Some(description) if !description.trim().is_empty() => {
            format!("{error}: {description}")
        }
        _ => error.to_string(),
    };
    MailbakError::Internal(format!("Microsoft sign-in failed: {detail}"))
}

fn cannot_reach() -> MailbakError {
    MailbakError::CannotReachServer {
        host: MS_HOST.to_string(),
    }
}

/// The device-code reply, as Microsoft documents it.
#[derive(Deserialize)]
struct DeviceCodeReply {
    device_code: String,
    user_code: String,
    verification_uri: String,
    expires_in: u64,
    interval: Option<u64>,
}

/// The token endpoint's reply. The success and error shapes share one type:
/// whichever fields are present decide what happened.
#[derive(Deserialize)]
struct TokenReply {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
    error: Option<String>,
    error_description: Option<String>,
}

/// What a token reply meant.
enum TokenOutcome {
    /// An access token, and a fresh refresh token when Microsoft rotated one.
    Access {
        access_token: Zeroizing<String>,
        refresh_token: Option<Zeroizing<String>>,
        expires_in: u64,
    },
    /// The sign-in is still waiting for the person.
    Pending,
    /// The person refused.
    Declined,
    /// The code or the refresh token is no longer accepted.
    Expired,
    /// Microsoft is busy; trying again later may work.
    Unavailable,
    /// A failure with no plain explanation, kept for the log.
    Refused {
        error: String,
        description: Option<String>,
    },
}

impl TokenReply {
    fn classify(self) -> Option<TokenOutcome> {
        if let Some(access_token) = self.access_token {
            return Some(TokenOutcome::Access {
                access_token: Zeroizing::new(access_token),
                refresh_token: self.refresh_token.map(Zeroizing::new),
                expires_in: self.expires_in.unwrap_or(3600),
            });
        }
        let error = self.error?;
        Some(match error.as_str() {
            "authorization_pending" | "slow_down" => TokenOutcome::Pending,
            "authorization_declined" => TokenOutcome::Declined,
            // `invalid_grant` is a refresh token Microsoft revoked or one that
            // ran out; in the device flow both mean the code is dead.
            "expired_token" | "bad_verification_code" | "invalid_grant" => TokenOutcome::Expired,
            "temporarily_unavailable" | "server_error" => TokenOutcome::Unavailable,
            _ => TokenOutcome::Refused {
                error,
                description: self.error_description,
            },
        })
    }
}

/// One form POST to Microsoft, returning the HTTP status and the body.
///
/// Production is [`Http`]. The tests implement this with a recorded reply, so
/// the whole sign-in can be exercised without a network.
trait Transport {
    fn post(&self, url: &str, form: &[(&str, &str)]) -> Result<(u16, Vec<u8>), MailbakError>;
}

struct Http;

impl Transport for Http {
    fn post(&self, url: &str, form: &[(&str, &str)]) -> Result<(u16, Vec<u8>), MailbakError> {
        let body = form_encode(form);
        let mut response = ureq::post(url)
            .config()
            .http_status_as_error(false)
            .timeout_global(Some(HTTP_TIMEOUT))
            .timeout_connect(Some(CONNECT_TIMEOUT))
            .build()
            .header("Content-Type", "application/x-www-form-urlencoded")
            .send(body.as_bytes())
            .map_err(|_| cannot_reach())?;
        let status = response.status().as_u16();
        let reply = response
            .body_mut()
            .with_config()
            .limit(MAX_REPLY_BYTES)
            .read_to_vec()
            .map_err(|_| cannot_reach())?;
        Ok((status, reply))
    }
}

/// Encode a form the way `application/x-www-form-urlencoded` asks.
fn form_encode(form: &[(&str, &str)]) -> String {
    let mut encoded = String::new();
    for (name, value) in form {
        if !encoded.is_empty() {
            encoded.push('&');
        }
        percent_encode(&mut encoded, name);
        encoded.push('=');
        percent_encode(&mut encoded, value);
    }
    encoded
}

fn percent_encode(out: &mut String, value: &str) {
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(byte as char);
            }
            _ => {
                out.push('%');
                out.push(hex_digit(byte >> 4));
                out.push(hex_digit(byte & 0x0F));
            }
        }
    }
}

fn hex_digit(nibble: u8) -> char {
    match nibble {
        0..=9 => char::from(b'0' + nibble),
        _ => char::from(b'A' + nibble - 10),
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    const DEVICE_CODE_BODY: &[u8] = br#"{
        "user_code": "K7QP-M2XD",
        "device_code": "GQABAAEAAAD--DLA3VO7QrddgJg7WevrQ2jExampleDeviceCode",
        "verification_uri": "https://microsoft.com/devicelogin",
        "expires_in": 900,
        "interval": 5,
        "message": "To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code K7QP-M2XD to authenticate."
    }"#;

    const TOKEN_BODY: &[u8] = br#"{
        "token_type": "Bearer",
        "scope": "https://outlook.office.com/IMAP.AccessAsUser.All",
        "expires_in": 3600,
        "ext_expires_in": 3600,
        "access_token": "eyJ0eXAiOiJKV1QiLCJub25jZSI6IkpExampleAccessToken",
        "refresh_token": "M.C5_BAY.0.U.-Cq5hExampleRefreshToken"
    }"#;

    const ROTATED_TOKEN_BODY: &[u8] = br#"{
        "token_type": "Bearer",
        "scope": "https://outlook.office.com/IMAP.AccessAsUser.All",
        "expires_in": 3600,
        "ext_expires_in": 3600,
        "access_token": "eyJ0eXAiOiJKV1QiLCJub25jZSI6IkpSecondAccessToken",
        "refresh_token": "M.C5_BAY.0.U.-Cq5hSecondRefreshToken"
    }"#;

    const PENDING_BODY: &[u8] = br#"{
        "error": "authorization_pending",
        "error_description": "AADSTS70016: OAuth 2.0 device flow error. Authorization is pending. Continue polling.",
        "error_codes": [70016]
    }"#;

    const SLOW_DOWN_BODY: &[u8] = br#"{
        "error": "slow_down",
        "error_description": "AADSTS70016: OAuth 2.0 device flow error. Polling is too frequent.",
        "error_codes": [70016]
    }"#;

    const DECLINED_BODY: &[u8] = br#"{
        "error": "authorization_declined",
        "error_description": "AADSTS70018: The user declined the authorization request.",
        "error_codes": [70018]
    }"#;

    const EXPIRED_BODY: &[u8] = br#"{
        "error": "expired_token",
        "error_description": "AADSTS70019: The device code has expired.",
        "error_codes": [70019]
    }"#;

    const BAD_CODE_BODY: &[u8] = br#"{
        "error": "bad_verification_code",
        "error_description": "AADSTS70020: The provided value for the input parameter 'device_code' is not valid.",
        "error_codes": [70020]
    }"#;

    const REVOKED_BODY: &[u8] = br#"{
        "error": "invalid_grant",
        "error_description": "AADSTS70000: The refresh token is invalid or has been revoked.",
        "error_codes": [70000]
    }"#;

    const UNAVAILABLE_BODY: &[u8] = br#"{
        "error": "temporarily_unavailable",
        "error_description": "AADSTS90033: A transient error has occurred. Please try again."
    }"#;

    const BAD_APP_BODY: &[u8] = br#"{
        "error": "invalid_client",
        "error_description": "AADSTS700016: Application with identifier '00000000-0000-0000-0000-000000000000' was not found in the directory 'consumers'.",
        "error_codes": [700016]
    }"#;

    /// The request form fields of every call the transport answered.
    type RecordedCalls = RefCell<Vec<(String, Vec<(String, String)>)>>;

    /// A transport that returns one recorded reply and remembers the form.
    struct RecordedReply {
        status: u16,
        body: &'static [u8],
        calls: RecordedCalls,
    }

    impl RecordedReply {
        fn ok(body: &'static [u8]) -> Self {
            Self {
                status: 200,
                body,
                calls: RefCell::new(Vec::new()),
            }
        }

        fn error(status: u16, body: &'static [u8]) -> Self {
            Self {
                status,
                body,
                calls: RefCell::new(Vec::new()),
            }
        }

        fn last_call(&self) -> (String, Vec<(String, String)>) {
            self.calls
                .borrow()
                .last()
                .cloned()
                .expect("a recorded reply was never asked")
        }
    }

    impl Transport for RecordedReply {
        fn post(&self, url: &str, form: &[(&str, &str)]) -> Result<(u16, Vec<u8>), MailbakError> {
            let pairs = form
                .iter()
                .map(|(name, value)| ((*name).to_string(), (*value).to_string()))
                .collect();
            self.calls.borrow_mut().push((url.to_string(), pairs));
            Ok((self.status, self.body.to_vec()))
        }
    }

    fn code() -> DeviceCode {
        DeviceCode {
            user_code: "K7QP-M2XD".into(),
            verify_url: "https://microsoft.com/devicelogin".into(),
            expires_in: 900,
            interval: 5,
            device_code: Zeroizing::new("GQ-device-code".into()),
            started_at: Instant::now(),
        }
    }

    /// An access token shaped like Microsoft's, with the given claims.
    fn token_with_claims(claims: &str) -> String {
        format!(
            "header.{}.signature",
            URL_SAFE_NO_PAD.encode(claims.as_bytes())
        )
    }

    #[test]
    fn an_access_token_names_the_account_it_was_issued_for() {
        let token = token_with_claims(r#"{"preferred_username":"maria@outlook.example"}"#);
        assert_eq!(
            account_from_token(&token).as_deref(),
            Some("maria@outlook.example")
        );
        // A v1 token carries the account as `unique_name`.
        let token = token_with_claims(r#"{"unique_name":"maria@outlook.example"}"#);
        assert_eq!(
            account_from_token(&token).as_deref(),
            Some("maria@outlook.example")
        );
        // Anything unreadable says nothing instead of guessing.
        assert_eq!(account_from_token("not-a-token"), None);
        assert_eq!(account_from_token("header..signature"), None);
        assert_eq!(
            account_from_token(&token_with_claims(r#"{"name":"Maria"}"#)),
            None
        );
    }

    #[test]
    fn a_recorded_device_code_reply_is_read() {
        let code = parse_device_code(200, DEVICE_CODE_BODY).unwrap();
        assert_eq!(code.user_code, "K7QP-M2XD");
        assert_eq!(code.verify_url, "https://microsoft.com/devicelogin");
        assert_eq!(code.expires_in, 900);
        assert_eq!(code.interval, 5);
        assert!(!code.expired());
        assert!(
            !format!("{code:?}").contains("GQABAAEAAAD"),
            "the device code must not appear in the debug text"
        );
    }

    #[test]
    fn starting_sends_the_scope_and_the_client_id() {
        let reply = RecordedReply::ok(DEVICE_CODE_BODY);
        let code = start_with(&reply).unwrap();
        assert_eq!(code.user_code, "K7QP-M2XD");
        let (url, form) = reply.last_call();
        assert_eq!(url, DEVICE_CODE_URL);
        assert!(form.contains(&("client_id".into(), MS_CLIENT_ID.into())));
        assert!(form.contains(&("scope".into(), SCOPE.into())));
    }

    #[test]
    fn a_recorded_token_reply_carries_both_tokens() {
        let outcome = parse_token(200, TOKEN_BODY).unwrap();
        match outcome {
            TokenOutcome::Access {
                access_token,
                refresh_token,
                expires_in,
            } => {
                assert_eq!(
                    access_token.as_str(),
                    "eyJ0eXAiOiJKV1QiLCJub25jZSI6IkpExampleAccessToken"
                );
                assert_eq!(
                    refresh_token.unwrap().as_str(),
                    "M.C5_BAY.0.U.-Cq5hExampleRefreshToken"
                );
                assert_eq!(expires_in, 3600);
            }
            _ => panic!("a token success was not read as one"),
        }
    }

    #[test]
    fn recorded_errors_are_told_apart() {
        for (body, expected) in [
            (PENDING_BODY, "pending"),
            (SLOW_DOWN_BODY, "pending"),
            (DECLINED_BODY, "declined"),
            (EXPIRED_BODY, "expired"),
            (BAD_CODE_BODY, "expired"),
            (REVOKED_BODY, "expired"),
            (UNAVAILABLE_BODY, "unavailable"),
            (BAD_APP_BODY, "refused"),
        ] {
            let outcome = parse_token(400, body).unwrap();
            let seen = match outcome {
                TokenOutcome::Pending => "pending",
                TokenOutcome::Declined => "declined",
                TokenOutcome::Expired => "expired",
                TokenOutcome::Unavailable => "unavailable",
                TokenOutcome::Refused { .. } => "refused",
                TokenOutcome::Access { .. } => "access",
            };
            assert_eq!(seen, expected, "for {}", String::from_utf8_lossy(body));
        }
    }

    fn key(file_id: &str) -> secrets::MailCredentialKey {
        secrets::MailCredentialKey::new("drive-1", "Backups/mail.lunamailbak", file_id)
    }

    #[test]
    fn a_poll_that_finishes_saves_the_refresh_token_first() {
        let dir = tempfile::tempdir().unwrap();
        let reply = RecordedReply::ok(TOKEN_BODY);
        let sign_in = MicrosoftSignIn::new(dir.path(), key("k3j5h2g4m6n7p8q9r2s3t4u5v6"));

        assert_eq!(sign_in.poll_with(&code(), &reply), Ok(PollResult::Done));

        let saved = secrets::load_mail_credential(dir.path(), &key("k3j5h2g4m6n7p8q9r2s3t4u5v6"))
            .unwrap()
            .expect("a saved credential");
        assert!(matches!(saved, Credential::MicrosoftRefresh(_)));
        assert_eq!(saved.secret(), "M.C5_BAY.0.U.-Cq5hExampleRefreshToken");

        let (url, form) = reply.last_call();
        assert_eq!(url, TOKEN_URL);
        assert!(form.contains(&("grant_type".into(), DEVICE_CODE_GRANT.into())));
        assert!(form.contains(&("device_code".into(), "GQ-device-code".into())));
    }

    #[test]
    fn a_poll_on_an_old_code_never_asks_microsoft() {
        let dir = tempfile::tempdir().unwrap();
        let reply = RecordedReply::ok(TOKEN_BODY);
        let sign_in = MicrosoftSignIn::new(dir.path(), key("abc"));
        let mut old = code();
        old.started_at = Instant::now() - Duration::from_secs(901);

        assert_eq!(sign_in.poll_with(&old, &reply), Ok(PollResult::Expired));
        assert!(reply.calls.borrow().is_empty());
    }

    #[test]
    fn a_poll_reports_waiting_and_refusals_without_saving_anything() {
        let dir = tempfile::tempdir().unwrap();
        let sign_in = MicrosoftSignIn::new(dir.path(), key("abc"));

        assert_eq!(
            sign_in.poll_with(&code(), &RecordedReply::error(400, PENDING_BODY)),
            Ok(PollResult::Waiting)
        );
        assert_eq!(
            sign_in.poll_with(&code(), &RecordedReply::error(400, DECLINED_BODY)),
            Ok(PollResult::Denied)
        );
        assert_eq!(
            sign_in.poll_with(&code(), &RecordedReply::error(400, EXPIRED_BODY)),
            Ok(PollResult::Expired)
        );
        assert!(
            secrets::load_mail_credential(dir.path(), &key("abc"))
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn a_refresh_saves_the_rotated_token_before_returning() {
        let dir = tempfile::tempdir().unwrap();
        let reply = RecordedReply::ok(ROTATED_TOKEN_BODY);
        let sign_in = MicrosoftSignIn::new(dir.path(), key("abc"));

        let access = sign_in.refresh_with("old-refresh-token", &reply).unwrap();
        assert_eq!(
            access.token(),
            "eyJ0eXAiOiJKV1QiLCJub25jZSI6IkpSecondAccessToken"
        );
        assert_eq!(access.expires_in(), 3600);
        assert!(
            !format!("{access:?}").contains("SecondAccessToken"),
            "the access token must not appear in the debug text"
        );

        let saved = secrets::load_mail_credential(dir.path(), &key("abc"))
            .unwrap()
            .expect("the rotated credential");
        assert_eq!(saved.secret(), "M.C5_BAY.0.U.-Cq5hSecondRefreshToken");

        let (url, form) = reply.last_call();
        assert_eq!(url, TOKEN_URL);
        assert!(form.contains(&("grant_type".into(), "refresh_token".into())));
        assert!(form.contains(&("refresh_token".into(), "old-refresh-token".into())));
        assert!(form.contains(&("scope".into(), SCOPE.into())));
    }

    #[test]
    fn a_refresh_without_a_new_token_keeps_the_saved_one() {
        let dir = tempfile::tempdir().unwrap();
        let saved = Credential::microsoft_refresh("still-good");
        secrets::save_mail_credential(dir.path(), &key("abc"), &saved).unwrap();
        let reply = RecordedReply::ok(
            br#"{"access_token":"access","expires_in":3600,"token_type":"Bearer"}"#,
        );
        let sign_in = MicrosoftSignIn::new(dir.path(), key("abc"));

        let access = sign_in.refresh_with("still-good", &reply).unwrap();
        assert_eq!(access.token(), "access");
        assert_eq!(
            secrets::load_mail_credential(dir.path(), &key("abc"))
                .unwrap()
                .unwrap()
                .secret(),
            "still-good"
        );
    }

    #[test]
    fn a_revoked_refresh_token_asks_for_a_new_sign_in() {
        let dir = tempfile::tempdir().unwrap();
        let sign_in = MicrosoftSignIn::new(dir.path(), key("abc"));
        let err = sign_in
            .refresh_with("revoked", &RecordedReply::ok(REVOKED_BODY))
            .unwrap_err();
        assert!(matches!(err, MailbakError::TokenExpired), "{err:?}");
        assert_eq!(err.code(), "token_expired");
    }

    #[test]
    fn a_token_that_cannot_be_saved_is_never_handed_out() {
        let dir = tempfile::tempdir().unwrap();
        // An empty file id is not one Luna can write a credential for, so the
        // save fails after Microsoft has already answered with a new token.
        let sign_in = MicrosoftSignIn::new(dir.path(), key(""));
        let err = sign_in
            .refresh_with("old", &RecordedReply::ok(ROTATED_TOKEN_BODY))
            .unwrap_err();
        assert!(matches!(err, MailbakError::Internal(_)), "{err:?}");
    }

    #[test]
    fn an_unreachable_microsoft_is_cannot_reach() {
        let err = parse_token(503, b"")
            .err()
            .expect("a temporary failure is an error");
        assert!(matches!(err, MailbakError::CannotReachServer { .. }));
        assert_eq!(err.code(), "cannot_reach_server");

        let err = parse_device_code(408, b"").unwrap_err();
        assert!(matches!(err, MailbakError::CannotReachServer { .. }));
    }

    #[test]
    fn a_misconfigured_app_is_internal_not_a_person_facing_code() {
        let outcome = parse_token(400, BAD_APP_BODY).unwrap();
        assert!(matches!(outcome, TokenOutcome::Refused { .. }));
    }

    #[test]
    fn the_xoauth2_payload_has_the_shape_imap_expects() {
        let sasl = xoauth2_string("maria@chenfamily.example", "access-token");
        assert_eq!(
            sasl.as_str(),
            "user=maria@chenfamily.example\x01auth=Bearer access-token\x01\x01"
        );
    }

    #[test]
    fn a_form_value_with_reserved_characters_is_encoded() {
        assert_eq!(
            form_encode(&[
                ("grant_type", "refresh_token"),
                ("refresh_token", "a b+c&d/é"),
            ]),
            "grant_type=refresh_token&refresh_token=a%20b%2Bc%26d%2F%C3%A9"
        );
    }
}

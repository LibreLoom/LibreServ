//! Device identity, pairing, and the rolling Luna Connect credential.
//!
//! The device token identifies this Luna, pairs it to an account, and proves
//! an off-LAN first-Admin setup. It is never a bearer credential: only
//! `connect-credential` authenticates requests after a device is bound.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Serialize;
use serde_json::{Value, json};

use super::{
    AGGRESSIVE_POLL_SECS, CONNECT_HTTP_CONNECT_TIMEOUT, CONNECT_HTTP_TIMEOUT, MAX_REPLY_BYTES,
    PollWake, STEADY_POLL_SECS, classify_403, map_transport_error, sanitize_base_url,
};

pub const DEVICE_TOKEN_FILE: &str = "device-token";
pub const CONNECT_CREDENTIAL_FILE: &str = "connect-credential";
/// The `connect.json` key that ties the saved credential to the device token
/// that claimed it: the blake3 fingerprint of the normalized token. Written
/// when a claim or reconciliation binds this Luna, cleared when the link is
/// dropped, so a credential left by an unfinished drop can be recognised.
const DEVICE_TOKEN_FINGERPRINT_KEY: &str = "device_token_fingerprint";
/// "This Luna was provisioned to use Luna Connect." Written when a device
/// token is saved and when a bearer is issued, and backfilled at startup from
/// any of the three. A file, not state in `connect.json`, so a factory reset
/// leaves it in place: only a provisioned Luna may poll the pairing-claim
/// route. Connect off means no device token, so no polling.
pub const CONNECT_MANAGED_FILE: &str = "connect-managed";
pub const LAN_OVERRIDE_FILE: &str = "lan-override";

pub const DEVICE_TOKEN_MALFORMED_MSG: &str = "This Luna's device token is not valid. Enter the device token from the quick-start guide in Settings -> About -> Advanced -> Device token.";
pub const CREDENTIAL_MALFORMED_MSG: &str =
    "This Luna's Luna Connect connection is damaged. Reconnect this Luna from Luna Connect.";
pub const CREDENTIAL_REJECTED_MSG: &str = "Luna Connect no longer accepts this Luna's connection. Open Luna Connect to reconnect this Luna.";
pub const CONNECT_UNREACHABLE_MSG: &str = "Luna can't reach Luna Connect, or Luna Connect has a problem. Check this Luna's internet connection. Luna will keep trying.";
pub const CONNECT_CHALLENGED_MSG: &str =
    "Luna Connect blocked a request from this Luna. Luna will keep trying.";

#[derive(Debug, thiserror::Error)]
pub enum ConnectError {
    #[error(
        "Luna couldn't reach Luna Connect, or Luna Connect had a problem. Check your internet connection, then try again."
    )]
    Unreachable,
    #[error("{msg}", msg = CONNECT_CHALLENGED_MSG)]
    GatewayChallenge,
    #[error("That name is already in use. Pick another.")]
    Conflict,
    /// Connect returned 401 for an invalid or unknown credential.
    #[error("{msg}", msg = CREDENTIAL_REJECTED_MSG)]
    InvalidToken,
    /// Connect returned the explicit `device_revoked` machine code.
    #[error("{msg}", msg = CREDENTIAL_REJECTED_MSG)]
    Revoked,
    /// Connect returned the explicit `device_unbound` machine code.
    #[error("This Luna isn't linked to a Luna Connect account right now.")]
    Unbound,
    #[error("No pairing is waiting for this Luna right now.")]
    NoPairing,
    #[error("Luna Connect did not accept this Luna's device token.")]
    PairingRejected,
    #[error("{0}")]
    Other(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectState {
    Unbound,
    Pairing,
    Bound,
    Revoked,
}

#[derive(Clone, Copy)]
enum RefreshMode {
    /// Normal bound-device refresh. Authentication failures settle locally.
    Normal,
    /// Reconcile a credential left beside stale unbound/revoked state.
    Recover,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConnectStatus {
    /// True only while a bound device has a usable rolling credential.
    pub connect_active: bool,
    pub lan_override: bool,
    pub enabled: bool,
    pub base_url: String,
    pub hostname: Option<String>,
    pub domain: Option<String>,
    pub subdomain: Option<String>,
    pub tunnel_active: bool,
    pub backup_unlocked: bool,
    pub cloud_backup: &'static str,
    pub paired: bool,
    pub unclaimed: bool,
    pub state: ConnectState,
    /// True once this Luna was provisioned to use Luna Connect: a device token
    /// was saved, or it has held a bearer. Recorded in a marker file that a
    /// factory reset leaves alone.
    pub managed: bool,
    /// Whether a valid device token is saved. The token itself has its own
    /// Admin-only route; the rolling credential is never exposed.
    pub device_token_set: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connect_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connect_unreachable: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tunnel_error: Option<String>,
    pub backup_sources: Vec<Value>,
}

struct ConnectAuth {
    device_token_path: PathBuf,
    credential_path: PathBuf,
    managed_path: PathBuf,
    /// Serializes pairing, polling, refresh, and token changes. In particular,
    /// a refresh may not race a token change and put a deleted credential back.
    operation_mu: Mutex<()>,
    refresh_mu: Mutex<()>,
    state_mu: Mutex<()>,
    rejected: Mutex<bool>,
    unreachable: Mutex<Option<&'static str>>,
    pairing_error: Mutex<Option<String>>,
    last_refresh: Mutex<Option<Instant>>,
    refresh_after: Mutex<Duration>,
}

pub struct ConnectService {
    pub(super) state_path: PathBuf,
    pub(super) base_url: String,
    pub(super) child: Arc<Mutex<Option<Child>>>,
    pub(super) active_tunnel_token: Arc<Mutex<Option<String>>>,
    pub(super) tunnel_mu: Mutex<()>,
    pub(super) tunnel_error: Mutex<Option<String>>,
    pub(super) cached_wan_ip: Mutex<Option<std::net::IpAddr>>,
    pub(super) poll_wake: Arc<PollWake>,
    pub(super) tunnel_watch: Arc<std::sync::atomic::AtomicU64>,
    pub(super) tunnel_exited: Arc<std::sync::atomic::AtomicBool>,
    pub(super) local_port: u16,
    auth: ConnectAuth,
}

impl ConnectService {
    pub fn new(data_dir: &Path, base_url: Option<String>) -> Self {
        // Connect has no opt-out marker: absence of a device token is the
        // empty, successful opt-out state.
        let _ = std::fs::remove_file(data_dir.join("disable-connect"));
        let state_path = data_dir.join("connect.json");
        let cached_wan_ip = std::fs::read_to_string(&state_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .and_then(|val| {
                val.get("wan_ip")
                    .and_then(|v| v.as_str())
                    .and_then(|s| s.trim().parse::<std::net::IpAddr>().ok())
            });
        let base_url = base_url
            .filter(|u| !u.is_empty())
            .map(sanitize_base_url)
            .unwrap_or_else(|| super::DEFAULT_CONNECT_URL.to_string());
        let service = Self {
            state_path,
            base_url,
            child: Arc::new(Mutex::new(None)),
            active_tunnel_token: Arc::new(Mutex::new(None)),
            tunnel_mu: Mutex::new(()),
            tunnel_error: Mutex::new(None),
            cached_wan_ip: Mutex::new(cached_wan_ip),
            poll_wake: Arc::new(PollWake::default()),
            tunnel_watch: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            tunnel_exited: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            local_port: 8090,
            auth: ConnectAuth {
                device_token_path: data_dir.join(DEVICE_TOKEN_FILE),
                credential_path: data_dir.join(CONNECT_CREDENTIAL_FILE),
                managed_path: data_dir.join(CONNECT_MANAGED_FILE),
                operation_mu: Mutex::new(()),
                refresh_mu: Mutex::new(()),
                state_mu: Mutex::new(()),
                rejected: Mutex::new(false),
                unreachable: Mutex::new(None),
                pairing_error: Mutex::new(None),
                last_refresh: Mutex::new(None),
                refresh_after: Mutex::new(Duration::from_secs(STEADY_POLL_SECS)),
            },
        };
        // Record a Luna that already has a device token, a credential, or a
        // saved bound state but no marker yet. This is the only place the
        // marker is backfilled: reads never write.
        service.backfill_managed_marker();
        service
    }

    pub fn with_local_port(mut self, port: u16) -> Self {
        if port > 0 {
            self.local_port = port;
        }
        self
    }

    #[cfg(test)]
    pub(super) fn state_mu_for_test(&self) -> &Mutex<()> {
        &self.auth.state_mu
    }

    pub fn status(&self) -> ConnectStatus {
        self.status_for(true)
    }

    /// The rolling credential is never part of this struct or returned by any
    /// API. `reveal_secrets` only gates the backup-source list.
    pub fn status_for(&self, reveal_secrets: bool) -> ConnectStatus {
        let state = self.load();
        let token = self.device_token().ok();
        let token_malformed = self.auth.device_token_path.is_file() && token.is_none();
        let credential = self.auth_token().ok();
        let credential_present = self.auth.credential_path.is_file();
        let rejected = self.rejected();
        let mut connect_state = self.connect_state(&state, credential.is_some());
        if rejected {
            connect_state = ConnectState::Revoked;
        } else if connect_state == ConnectState::Bound && credential.is_none() {
            // A missing credential is not a revocation: only Connect's explicit
            // `device_revoked` sets the rejected flag or saves revoked state.
            // The next poll settles this to unbound and claims again.
            connect_state = ConnectState::Unbound;
        }
        let active = connect_state == ConnectState::Bound
            && credential.is_some()
            && !rejected
            && token.is_some();
        let hostname = active
            .then(|| {
                state
                    .get("hostname")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .flatten();
        let tunnel_token = state
            .get("tunnel_token")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let tunnel_active = active
            && (self.tunnel_running()
                || (tunnel_token.starts_with("mock-")
                    && state
                        .get("tunnel_active")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false)));
        let enabled =
            active && (!hostname.as_deref().unwrap_or("").is_empty() || !tunnel_token.is_empty());
        let backup_unlocked = state
            .get("backup_unlocked")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let cloud_backup = if !active {
            super::CLOUD_BACKUP_NOT_LINKED
        } else if !backup_unlocked {
            super::CLOUD_BACKUP_NO_PAYMENT
        } else {
            super::CLOUD_BACKUP_READY
        };
        let connect_error =
            if token_malformed || (connect_state == ConnectState::Bound && token.is_none()) {
                Some(DEVICE_TOKEN_MALFORMED_MSG.to_string())
            } else if credential_present && credential.is_none() {
                Some(CREDENTIAL_MALFORMED_MSG.to_string())
            } else if connect_state == ConnectState::Revoked {
                Some(CREDENTIAL_REJECTED_MSG.to_string())
            } else {
                self.pairing_error()
            };
        let unreachable = if connect_error.is_some() {
            None
        } else {
            self.unreachable_message()
        };
        let mut tunnel_err = self.tunnel_error_message();
        if tunnel_err.is_none()
            && active
            && enabled
            && hostname.is_some()
            && !tunnel_active
            && connect_error.is_none()
        {
            tunnel_err = Some(super::TUNNEL_NOT_RUNNING_MSG.to_string());
        }
        ConnectStatus {
            connect_active: active,
            lan_override: self.lan_override(),
            enabled,
            base_url: self.base_url.clone(),
            domain: hostname.clone(),
            hostname,
            subdomain: active
                .then(|| {
                    state
                        .get("subdomain")
                        .and_then(|v| v.as_str())
                        .map(str::to_string)
                })
                .flatten(),
            tunnel_active,
            backup_unlocked: backup_unlocked && active,
            cloud_backup,
            paired: active,
            unclaimed: matches!(connect_state, ConnectState::Unbound | ConnectState::Pairing),
            state: connect_state,
            managed: self.is_connect_managed(),
            device_token_set: token.is_some(),
            connect_error,
            connect_unreachable: unreachable.map(str::to_string),
            tunnel_error: tunnel_err,
            backup_sources: if reveal_secrets && active {
                state
                    .get("backup_sources")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default()
            } else {
                Vec::new()
            },
        }
    }

    pub fn tunnel_watched(&self) -> bool {
        self.tunnel_watch.load(std::sync::atomic::Ordering::Acquire) != 0
    }

    pub fn take_tunnel_exit(&self) -> bool {
        self.tunnel_exited
            .swap(false, std::sync::atomic::Ordering::AcqRel)
    }

    pub fn poll_wake(&self) -> Arc<PollWake> {
        self.poll_wake.clone()
    }

    pub fn has_device_token(&self) -> bool {
        self.device_token().is_ok()
    }

    /// True when this Luna was provisioned to use Luna Connect: a device token
    /// was saved, or it has held a bearer, recorded in a file that a factory
    /// reset leaves alone. Connect off means no device token, so it never polls.
    pub fn is_connect_managed(&self) -> bool {
        self.auth.managed_path.is_file()
    }

    /// Record that this Luna was provisioned to use Luna Connect. The marker is
    /// a gate, not a credential: a failed write is logged and never fails the
    /// caller.
    fn mark_connect_managed(&self) {
        if self.is_connect_managed() {
            return;
        }
        if let Err(err) = write_private_file(&self.auth.managed_path, b"managed\n") {
            tracing::warn!(error = %err, "could not save the Luna Connect managed marker");
        }
    }

    /// Link a Luna that predates the marker, or that was provisioned straight
    /// onto disk: a valid device token, a usable rolling credential, or a saved
    /// bound state all mean it was set up for Connect. Runs at startup only.
    fn backfill_managed_marker(&self) {
        if self.is_connect_managed() {
            return;
        }
        if self.has_device_token()
            || self.auth_token().is_ok()
            || self.connect_state(&self.load(), false) == ConnectState::Bound
        {
            self.mark_connect_managed();
        }
    }

    /// LAN lockdown and normal Connect work depend on a bound rolling
    /// credential, never on the presence of the device token.
    /// The Connect account this Luna was claimed by, learned when it was claimed.
    /// `None` while not linked, or for a link made before Connect reported it.
    pub fn bound_account_id(&self) -> Option<String> {
        if !self.is_connect_active() {
            return None;
        }
        self.load()
            .get("account_id")
            .and_then(|v| v.as_str())
            .map(str::to_string)
    }

    /// The stable Connect device id returned when this Luna was claimed.
    /// `None` while not linked. Replacing or removing the device token clears
    /// it, because that leaves this Luna offline until it pairs again.
    pub fn bound_device_id(&self) -> Option<String> {
        self.load()
            .get("device_id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
    }

    pub fn is_connect_active(&self) -> bool {
        if self.rejected() {
            return false;
        }
        let credential_valid = self.auth_token().is_ok();
        if self.connect_state(&self.load(), credential_valid) != ConnectState::Bound
            || !credential_valid
        {
            return false;
        }
        self.device_token().is_ok()
    }

    pub fn poll_needed(&self) -> bool {
        let credential = self.auth_token().ok();
        let state = self.load();
        match self.connect_state(&state, credential.is_some()) {
            ConnectState::Bound => !self.rejected() || credential.is_some(),
            // A credential beside stale unbound/revoked state is recovered
            // through Connect, never sent to the pairing-claim loop. Claiming
            // needs more than a stale label: only a Luna provisioned for
            // Connect (a device token or a bearer) may phone home.
            ConnectState::Unbound | ConnectState::Pairing | ConnectState::Revoked => {
                credential.is_some() || (self.is_connect_managed() && self.has_device_token())
            }
        }
    }

    pub fn lan_override(&self) -> bool {
        self.auth
            .device_token_path
            .parent()
            .is_some_and(|data_dir| data_dir.join(LAN_OVERRIDE_FILE).exists())
    }

    pub fn wan_ip(&self) -> Option<std::net::IpAddr> {
        *self.cached_wan_ip.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn set_cached_wan_ip(&self, ip: std::net::IpAddr) {
        *self.cached_wan_ip.lock().unwrap_or_else(|e| e.into_inner()) = Some(ip);
    }

    pub fn ensure_device_token_from_mag(&self) -> crate::system::factory_mag::MagFetchOutcome {
        self.ensure_device_token_from_mag_with_options(
            crate::system::factory_mag::MagFetchOptions::default(),
        )
    }

    pub(super) fn ensure_device_token_from_mag_with_options(
        &self,
        options: crate::system::factory_mag::MagFetchOptions,
    ) -> crate::system::factory_mag::MagFetchOutcome {
        let _operation = self
            .auth
            .operation_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        // Pairing writes and claim polling take this same lock, so the magazine
        // read cannot cross a token change.
        let outcome = crate::system::factory_mag::fetch_device_token_from_mag(
            &self.auth.device_token_path,
            &options,
        );
        if matches!(
            outcome,
            crate::system::factory_mag::MagFetchOutcome::Fetched { .. }
        ) {
            // A factory magazine provisions this Luna for Connect, exactly like
            // typing the token in: it may claim a pairing window right away.
            self.mark_connect_managed();
            self.poll_wake.wake();
        }
        outcome
    }

    pub fn device_token(&self) -> Result<String, ConnectError> {
        read_trimmed(&self.auth.device_token_path)
            .map(|raw| normalize_device_token(&raw))
            .filter(|token| is_device_token_format(token))
            .ok_or_else(|| ConnectError::Other(DEVICE_TOKEN_MALFORMED_MSG.into()))
    }

    /// The saved token in groups of four, for display in Admin settings.
    pub fn device_token_grouped(&self) -> Result<String, ConnectError> {
        self.device_token().map(|token| group_device_token(&token))
    }

    /// Constant-time check of a typed token against the saved one, ignoring
    /// case, grouping, and lookalike letters. False when none is saved.
    pub fn device_token_matches(&self, candidate: &str) -> bool {
        let Ok(saved) = self.device_token() else {
            return false;
        };
        let candidate = normalize_device_token(candidate);
        if !is_device_token_format(&candidate) {
            return false;
        }
        constant_time_eq(saved.as_bytes(), candidate.as_bytes())
    }

    /// Save or replace the device token. Local-only: no Connect request. A
    /// saved token is consent to use Connect, so it also records the managed
    /// marker: the next poll may claim a pairing window that Connect has opened
    /// for this Luna. Saving the same token again changes nothing but the
    /// marker, which is restored if it went missing.
    ///
    /// A different token ends the old link locally (`drop_link_for_token_change`):
    /// this Luna goes offline until it pairs again. The Connect account keeps
    /// its own link and backups.
    pub fn set_device_token(&self, device_token: &str) -> Result<(), ConnectError> {
        let token = normalize_device_token(device_token);
        if !is_device_token_format(&token) {
            return Err(ConnectError::Other(
                "That device token is not valid. Copy all 20 characters from the quick-start guide or Luna Connect."
                    .into(),
            ));
        }
        let _operation = self
            .auth
            .operation_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        // A Luna provisioned with a token may pair, even on its first run: this
        // is how Connect's onboarding window is claimed. This runs before the
        // same-token return, so saving the token already on disk restores a
        // marker that a crash or an interrupted write left missing.
        self.mark_connect_managed();
        if self.device_token().ok().as_deref() == Some(token.as_str()) {
            return Ok(());
        }
        // Stage the new token beside the old one. It becomes `device-token`
        // only after the old link is gone: if the drop fails, the old token
        // stays, so a retry re-runs the whole change instead of matching the
        // new token and leaving the old bearer live.
        let staged = stage_private_file(
            &self.auth.device_token_path,
            format!("{token}\n").as_bytes(),
        )?;
        if let Err(err) = self.drop_link_for_token_change() {
            staged.discard();
            return Err(err);
        }
        // The link is already dropped and unbound. A failed rename here leaves
        // an offline Luna with the old token, and the retry drops again (a
        // drop with no credential and unbound state is a no-op) before it
        // commits the new one.
        staged.commit()?;
        *self
            .auth
            .pairing_error
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
        self.clear_unreachable();
        self.poll_wake.wake();
        crate::system::console::request_refresh();
        Ok(())
    }

    /// Opt out of Connect: forget the device token and stop polling. Allowed in
    /// any state. A Luna that still held a bearer drops it with the rest of
    /// `drop_link_for_token_change`, so an opted-out Luna must not keep the old
    /// link live: it ends up offline instead of pointing at the account its
    /// token used to reach.
    pub fn remove_device_token(&self) -> Result<(), ConnectError> {
        let _operation = self
            .auth
            .operation_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match std::fs::remove_file(&self.auth.device_token_path) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => {
                return Err(ConnectError::Other(
                    "Luna couldn't remove the device token. Try again.".into(),
                ));
            }
        }
        let _ = crate::datadir::sync_parent_directory(&self.auth.device_token_path);
        self.drop_link_for_token_change()?;
        *self
            .auth
            .pairing_error
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
        self.clear_unreachable();
        self.poll_wake.wake();
        crate::system::console::request_refresh();
        Ok(())
    }

    /// End the old link locally after the device token was set or removed: the
    /// bearer, the bound configuration and the tunnel belong to the old token,
    /// so they are cleared and the saved state becomes unbound. No Connect
    /// request is made and no new state is introduced: the Luna is simply
    /// offline. The managed marker stays, because this Luna was provisioned.
    fn drop_link_for_token_change(&self) -> Result<(), ConnectError> {
        if !self.auth.credential_path.exists()
            && self.connect_state(&self.load(), false) == ConnectState::Unbound
        {
            return Ok(());
        }
        self.finish_local_auth_state(ConnectState::Unbound)
    }

    pub fn public_hostname(&self) -> Option<String> {
        if !self.is_connect_active() {
            return None;
        }
        self.load()
            .get("hostname")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    }

    pub fn tunnel_ready(&self) -> bool {
        if !self.is_connect_active() {
            return false;
        }
        let state = self.load();
        let token = state
            .get("tunnel_token")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if token.is_empty() {
            return false;
        }
        if token.starts_with("mock-") {
            return true;
        }
        self.tunnel_running()
    }

    pub fn poll_interval_secs(&self, setup_wizard_open: bool) -> u64 {
        let state = self.load();
        match self.connect_state(&state, self.auth_token().is_ok()) {
            ConnectState::Unbound | ConnectState::Pairing => {
                if self.is_connect_managed() && self.has_device_token() {
                    AGGRESSIVE_POLL_SECS
                } else {
                    // Without a device token there is no claim to make, so the
                    // Luna must not wake every 10 s for one.
                    STEADY_POLL_SECS
                }
            }
            ConnectState::Revoked => {
                // The ordinary revoked Luna is not "unreachable": it must still
                // poll fast enough to claim a Recover window inside its 10
                // minutes, just like the unbound/pairing branch.
                if self.is_connect_managed()
                    && (self.has_device_token() || self.unreachable_message().is_some())
                {
                    AGGRESSIVE_POLL_SECS
                } else {
                    STEADY_POLL_SECS
                }
            }
            ConnectState::Bound => {
                if self.tunnel_ready() && self.unreachable_message().is_none() {
                    STEADY_POLL_SECS
                } else if setup_wizard_open
                    || self.expects_tunnel_connector()
                    || self.unreachable_message().is_some()
                {
                    AGGRESSIVE_POLL_SECS
                } else {
                    STEADY_POLL_SECS
                }
            }
        }
    }

    pub fn expects_tunnel(&self) -> bool {
        self.expects_tunnel_connector()
    }

    pub(super) fn expects_tunnel_connector(&self) -> bool {
        if !self.is_connect_active() {
            return false;
        }
        let state = self.load();
        let has_token = state
            .get("tunnel_token")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.is_empty());
        let has_hostname = state
            .get("hostname")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.is_empty());
        has_token || has_hostname
    }

    pub fn restore_tunnel_from_disk(&self) {
        if self.is_connect_active() {
            let _ = self.ensure_tunnel();
        }
    }

    pub fn ensure_tunnel_if_needed(&self) {
        if self.expects_tunnel_connector() && !self.tunnel_ready() {
            tracing::info!(
                "ensuring cloudflared despite Connect poll failure (local tunnel credentials present)"
            );
            let _ = self.ensure_tunnel();
        }
    }

    /// One poll cycle: refresh a bound credential when due and pull status, or
    /// claim pairing while not bound.
    pub fn poll_status(&self) -> bool {
        let _operation = self
            .auth
            .operation_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let reconnect = self.poll_wake.take_reconnect();
        let credential = self.auth_token().ok();
        let state = self.load();
        let state = self.connect_state(&state, credential.is_some());
        if credential.is_some() && (self.rejected() || state != ConnectState::Bound) {
            if !self.reconcile_credential_inner() {
                return false;
            }
            return self.poll_bound(false);
        }
        match state {
            ConnectState::Bound => self.poll_bound(reconnect),
            ConnectState::Unbound | ConnectState::Pairing | ConnectState::Revoked => {
                self.poll_pairing()
            }
        }
    }

    fn poll_bound(&self, reconnect: bool) -> bool {
        if self.rejected() {
            return false;
        }
        let Ok(mut token) = self.auth_token() else {
            // A saved bound state with no usable credential is a lost
            // credential, not a revocation.
            let _ = self.credential_lost_inner();
            return false;
        };
        if self.refresh_due(reconnect) {
            match self.refresh_credential_inner(true) {
                Ok(()) => match self.auth_token() {
                    Ok(next) => token = next,
                    Err(_) => {
                        let _ = self.credential_lost_inner();
                        return false;
                    }
                },
                Err(ConnectError::InvalidToken | ConnectError::Revoked | ConnectError::Unbound) => {
                    return false;
                }
                Err(err) => {
                    self.note_unreachable(&err);
                    // The current credential does not expire with time. A
                    // failed refresh must not tear down an otherwise working
                    // tunnel; status can still use it.
                }
            }
        }
        match self.call_device_status(&token) {
            Ok(remote) => self.apply_status_reply(&remote),
            Err(ConnectError::Unbound) => {
                let _ = self.clear_to_unbound_inner();
                false
            }
            Err(ConnectError::Revoked) => {
                let _ = self.mark_revoked_inner();
                false
            }
            Err(ConnectError::InvalidToken) => {
                // A normal route rejects the previous token immediately after
                // rotation. The refresh route accepts it for 60 seconds, so
                // recover a lost refresh response before dropping the
                // credential. If that one recovery fails too, the credential is
                // gone, not revoked: only an explicit 403 device_revoked is a
                // revocation.
                match self.refresh_credential_inner(true) {
                    Ok(()) => match self.auth_token() {
                        Ok(next) => match self.call_device_status(&next) {
                            Ok(remote) => self.apply_status_reply(&remote),
                            Err(ConnectError::Unbound) => {
                                let _ = self.clear_to_unbound_inner();
                                false
                            }
                            Err(ConnectError::Revoked) => {
                                let _ = self.mark_revoked_inner();
                                false
                            }
                            Err(ConnectError::InvalidToken) => {
                                let _ = self.credential_lost_inner();
                                false
                            }
                            Err(err) => {
                                self.note_unreachable(&err);
                                if self.expects_tunnel_connector() {
                                    let _ = self.ensure_tunnel();
                                }
                                false
                            }
                        },
                        Err(_) => {
                            let _ = self.credential_lost_inner();
                            false
                        }
                    },
                    Err(ConnectError::InvalidToken) => {
                        let _ = self.credential_lost_inner();
                        false
                    }
                    Err(ConnectError::Revoked) => {
                        let _ = self.mark_revoked_inner();
                        false
                    }
                    Err(ConnectError::Unbound) => false,
                    Err(err) => {
                        self.note_unreachable(&err);
                        if self.expects_tunnel_connector() {
                            let _ = self.ensure_tunnel();
                        }
                        false
                    }
                }
            }
            Err(err) => {
                self.note_unreachable(&err);
                if self.expects_tunnel_connector() {
                    let _ = self.ensure_tunnel();
                }
                false
            }
        }
    }

    fn apply_status_reply(&self, remote: &Value) -> bool {
        let remote_ip = remote
            .get("wan_ip")
            .and_then(|v| v.as_str())
            .and_then(|ip| ip.trim().parse::<std::net::IpAddr>().ok());
        let fallback_ip = if remote_ip.is_none()
            && self
                .cached_wan_ip
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none()
        {
            detect_public_ip_fallback()
        } else {
            None
        };
        let saved = self.update_state(|state| {
            apply_remote_status(state, remote);
            if let Some(ip) = remote_ip.or(fallback_ip) {
                state["wan_ip"] = json!(ip.to_string());
            }
            state["state"] = json!("bound");
            state["bound"] = json!(true);
            state["paired"] = json!(true);
            self.record_token_fingerprint(state);
        });
        if let Err(err) = saved {
            self.note_unreachable(&err);
            return false;
        }
        if let Some(ip) = remote_ip.or(fallback_ip) {
            *self.cached_wan_ip.lock().unwrap_or_else(|e| e.into_inner()) = Some(ip);
        }
        self.set_rejected(false);
        self.clear_unreachable();
        *self
            .auth
            .pairing_error
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
        let _ = self.ensure_tunnel();
        true
    }

    fn poll_pairing(&self) -> bool {
        // Only a Luna provisioned for Connect may claim a pairing window: it
        // has a device token or has held a bearer. Connect off means no token,
        // so a local-only Luna never phones home, and a remote unbind leaves no
        // claimable window until someone reopens pairing in Connect.
        if !self.is_connect_managed() {
            return false;
        }
        // No token on disk: no poll, and Connect stays off.
        let Ok(device_token) = self.device_token() else {
            return false;
        };
        match self.call_json_status_within(
            "POST",
            "/api/v1/devices/pair/claim",
            None,
            Some(json!({ "device_token": group_device_token(&device_token) })),
            CONNECT_HTTP_TIMEOUT,
        ) {
            Ok(claimed) => {
                let Some(token) = claimed
                    .get("auth_token")
                    .and_then(|v| v.as_str())
                    .filter(|token| is_auth_token_format(token))
                else {
                    self.note_unreachable(&ConnectError::Other(
                        "Luna Connect answered, but Luna could not use the reply.".into(),
                    ));
                    return false;
                };
                let Some(device_id) = claimed
                    .get("device_id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                else {
                    self.note_unreachable(&ConnectError::Other(
                        "Luna Connect answered, but Luna could not use the reply.".into(),
                    ));
                    return false;
                };
                if let Err(err) =
                    write_private_file(&self.auth.credential_path, format!("{token}\n").as_bytes())
                {
                    self.note_unreachable(&err);
                    return false;
                }
                // This Luna now holds a bearer, so it is managed from here on,
                // even if the state save below fails or power is lost now.
                self.mark_connect_managed();
                // Connect has already bound the device. If the state save
                // fails (or power is lost now), retain the issued credential:
                // the next poll reconciles it instead of claiming forever.
                // No fingerprint is saved then, and a credential without one
                // is reconciled rather than discarded.
                let device_id = device_id.to_string();
                let account_id = claimed
                    .get("account_id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .map(str::to_string);
                if let Err(err) = self.update_state(|state| {
                    clear_bound_fields(state);
                    if let Some(account_id) = &account_id {
                        state["account_id"] = json!(account_id);
                    }
                    state["state"] = json!("bound");
                    state["bound"] = json!(true);
                    state["paired"] = json!(true);
                    state["device_id"] = json!(device_id);
                    state["backup_unlocked"] = json!(false);
                    self.record_token_fingerprint(state);
                }) {
                    self.note_unreachable(&err);
                    return false;
                }
                let seconds = claimed
                    .get("refresh_after_seconds")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(STEADY_POLL_SECS)
                    .clamp(5, STEADY_POLL_SECS);
                *self
                    .auth
                    .refresh_after
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()) = Duration::from_secs(seconds);
                *self
                    .auth
                    .last_refresh
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
                self.set_rejected(false);
                self.clear_unreachable();
                *self
                    .auth
                    .pairing_error
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()) = None;
                // The claim reply only names the link; the address, tunnel, and
                // payment state live on the device status route. A reopen keeps
                // them on the server, so pull them now: the request that
                // completes the claim must not answer "connected" with no
                // address and no payment while the next poll is still minutes
                // away. A status failure never undoes the claim.
                match self.call_device_status(token) {
                    Ok(remote) => {
                        if !self.apply_status_reply(&remote) {
                            tracing::warn!(
                                "Luna Connect accepted this Luna, but the status reply could not be saved"
                            );
                        }
                    }
                    Err(err) => {
                        tracing::warn!(error = ?err, "could not fetch this Luna's status after claiming it");
                        self.note_unreachable(&err);
                    }
                }
                self.poll_wake.wake();
                true
            }
            Err(ConnectError::NoPairing) => {
                self.clear_unreachable();
                *self
                    .auth
                    .pairing_error
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()) = None;
                false
            }
            Err(ConnectError::PairingRejected) => {
                self.clear_unreachable();
                *self.auth.pairing_error.lock().unwrap_or_else(|e| e.into_inner()) =
                    Some("Luna Connect did not accept this Luna's device token. Check it in Settings -> About -> Advanced -> Device token.".into());
                false
            }
            Err(err) => {
                self.note_unreachable(&err);
                false
            }
        }
    }

    /// Rotate the credential. A lost response leaves the old credential in
    /// place; Connect accepts it on this endpoint for 60 seconds, so the next
    /// attempt can recover the new credential.
    pub fn refresh_credential(&self, force: bool) -> Result<(), ConnectError> {
        let _operation = self
            .auth
            .operation_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        self.refresh_credential_inner(force)
    }

    fn refresh_credential_inner(&self, force: bool) -> Result<(), ConnectError> {
        self.refresh_credential_inner_mode(force, RefreshMode::Normal)
    }

    fn refresh_credential_inner_mode(
        &self,
        force: bool,
        mode: RefreshMode,
    ) -> Result<(), ConnectError> {
        match mode {
            RefreshMode::Normal => {
                if self.rejected() {
                    return Err(ConnectError::InvalidToken);
                }
                if self.connect_state(&self.load(), true) != ConnectState::Bound {
                    return Err(ConnectError::Unbound);
                }
            }
            RefreshMode::Recover => {}
        }
        let _refresh = self
            .auth
            .refresh_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !force && !self.refresh_due(false) {
            return Ok(());
        }
        let old = self.auth_token()?;
        let reply = self.call_json_status_within(
            "POST",
            "/api/v1/token/refresh",
            Some(&old),
            None,
            CONNECT_HTTP_TIMEOUT,
        );
        let reply = match reply {
            Ok(reply) => reply,
            Err(
                err @ (ConnectError::InvalidToken | ConnectError::Revoked | ConnectError::Unbound),
            ) => {
                if matches!(mode, RefreshMode::Normal) {
                    match &err {
                        ConnectError::Revoked => {
                            let _ = self.mark_revoked_inner();
                        }
                        ConnectError::InvalidToken => {
                            let _ = self.credential_lost_inner();
                        }
                        ConnectError::Unbound => {
                            let _ = self.clear_to_unbound_inner();
                        }
                        _ => {}
                    }
                }
                return Err(err);
            }
            Err(err) => {
                self.note_unreachable(&err);
                return Err(err);
            }
        };
        let Some(next) = reply
            .get("auth_token")
            .and_then(|v| v.as_str())
            .filter(|token| is_auth_token_format(token))
        else {
            return Err(ConnectError::Other(
                "Luna Connect answered, but Luna could not use the reply.".into(),
            ));
        };
        write_private_file(&self.auth.credential_path, format!("{next}\n").as_bytes())?;
        if let Some(seconds) = reply.get("refresh_after_seconds").and_then(|v| v.as_u64()) {
            *self
                .auth
                .refresh_after
                .lock()
                .unwrap_or_else(|e| e.into_inner()) =
                Duration::from_secs(seconds.clamp(5, STEADY_POLL_SECS));
        }
        *self
            .auth
            .last_refresh
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
        self.clear_unreachable();
        Ok(())
    }

    /// Settle a credential that survived a crash beside an unbound/revoked
    /// label. Refresh is the only route allowed to use the rotation overlap, so
    /// it can distinguish a stale local label from a lost claim/state write.
    fn reconcile_credential_inner(&self) -> bool {
        match self.refresh_credential_inner_mode(true, RefreshMode::Recover) {
            Ok(()) => {}
            Err(ConnectError::Unbound) => {
                let _ = self.clear_to_unbound_inner();
                return false;
            }
            Err(ConnectError::Revoked) => {
                let _ = self.mark_revoked_inner();
                return false;
            }
            Err(ConnectError::InvalidToken) => {
                // The credential survived a crash but Connect no longer accepts
                // it. Drop it and wait to be claimed again; this is not a
                // revocation.
                let _ = self.credential_lost_inner();
                return false;
            }
            Err(err) => {
                self.note_unreachable(&err);
                return false;
            }
        }
        if let Err(err) = self.update_state(|state| {
            clear_bound_fields(state);
            state["state"] = json!("bound");
            state["bound"] = json!(true);
            state["paired"] = json!(true);
            state["backup_unlocked"] = json!(false);
            self.record_token_fingerprint(state);
        }) {
            // The refreshed credential is still useful. Keep it and the stale
            // state so the next boot/poll retries this reconciliation.
            self.set_rejected(true);
            self.note_unreachable(&err);
            return false;
        }
        self.set_rejected(false);
        self.clear_unreachable();
        true
    }

    fn refresh_due(&self, reconnect: bool) -> bool {
        if reconnect {
            return true;
        }
        let last = self
            .auth
            .last_refresh
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let after = self
            .auth
            .refresh_after
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        last.is_none_or(|at| at.elapsed() >= *after)
    }

    fn clear_to_unbound_inner(&self) -> Result<(), ConnectError> {
        self.finish_local_auth_state(ConnectState::Unbound)
    }

    /// Record that Connect no longer accepts this Luna's credential: the
    /// rejected flag, the revoked state, and no credential on disk.
    fn mark_revoked_inner(&self) -> Result<(), ConnectError> {
        self.set_rejected(true);
        self.finish_local_auth_state(ConnectState::Revoked)
    }

    /// The saved credential stopped working without Connect saying the device
    /// was revoked: it was lost, rotated away, wiped, or this Luna is the
    /// transient 401 right after a pairing reopen. Drop the credential durably
    /// (credential first, then state), stop the tunnel, and save unbound. The
    /// rejected flag stays false, the device token and managed marker stay, and
    /// the next poll claims a reopened pairing window. Only an explicit 403
    /// `device_revoked` may show revocation copy.
    fn credential_lost_inner(&self) -> Result<(), ConnectError> {
        tracing::warn!(
            "Luna Connect no longer accepts this Luna's saved credential; dropping it and waiting to be claimed again"
        );
        self.finish_local_auth_state(ConnectState::Unbound)
    }

    /// End the old link locally: stop the tunnel, remove the credential, then
    /// save the non-bound answer. The credential goes first so a crash, a full
    /// disk, or a failed state save can never leave a usable bearer beside an
    /// unbound or revoked label; the retry then only has to save the state,
    /// because removing an absent credential is a no-op. Until that save lands,
    /// status reports a saved bound state with no credential as unbound, never
    /// revoked.
    fn finish_local_auth_state(&self, state: ConnectState) -> Result<(), ConnectError> {
        self.stop_tunnel();
        remove_file_durable(&self.auth.credential_path)?;
        self.update_state(|saved| {
            clear_bound_fields(saved);
            // The account id identifies the old link, so it goes with the rest
            // of the bound configuration. `clear_bound_fields` also clears the
            // device-token fingerprint, since it names the link's token.
            if let Some(object) = saved.as_object_mut() {
                object.remove("account_id");
            }
            match state {
                ConnectState::Unbound => {
                    saved["state"] = json!("unbound");
                    saved["bound"] = json!(false);
                    saved["paired"] = json!(false);
                }
                ConnectState::Revoked => {
                    saved["state"] = json!("revoked");
                    saved["bound"] = json!(false);
                    saved["paired"] = json!(false);
                }
                ConnectState::Bound | ConnectState::Pairing => unreachable!(),
            }
        })?;
        *self.cached_wan_ip.lock().unwrap_or_else(|e| e.into_inner()) = None;
        self.set_rejected(state == ConnectState::Revoked);
        self.clear_unreachable();
        *self
            .auth
            .pairing_error
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
        *self
            .auth
            .last_refresh
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
        self.clear_tunnel_error();
        Ok(())
    }

    pub fn sync_status_from_cloud(&self) {
        let _ = self.poll_status();
    }

    /// Settle an explicit binding response from a request outside the poll
    /// operation. A stale reply for a rotated credential must not undo a newer
    /// pairing, so the credential is checked again under the operation lock.
    pub(crate) fn settle_explicit_auth_failure(&self, token: &str, err: &ConnectError) {
        if !matches!(err, ConnectError::Unbound | ConnectError::Revoked) {
            return;
        }
        let _operation = self
            .auth
            .operation_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if self.auth_token().ok().as_deref() != Some(token) {
            return;
        }
        let settled = match err {
            ConnectError::Unbound => self.clear_to_unbound_inner(),
            ConnectError::Revoked => self.mark_revoked_inner(),
            _ => return,
        };
        if let Err(error) = settled {
            tracing::warn!(error = ?error, "could not persist Luna Connect's authentication answer");
        }
    }

    /// The rolling bearer credential. It is never returned by an HTTP API.
    /// Revoked and unbound states cannot authorize normal work.
    pub fn token(&self) -> Result<String, ConnectError> {
        if !self.is_connect_active() {
            return Err(ConnectError::Unbound);
        }
        self.auth_token()
    }

    fn auth_token(&self) -> Result<String, ConnectError> {
        let token = read_trimmed(&self.auth.credential_path)
            .filter(|token| is_auth_token_format(token))
            .ok_or_else(|| ConnectError::Other(CREDENTIAL_MALFORMED_MSG.into()))?;
        // A credential belongs to the device token that claimed it. A saved
        // fingerprint that does not describe the token on disk means the link
        // was dropped for a token change or removal that did not finish: using
        // it would resurrect the old account's link and tunnel. Treat it as
        // absent and delete it best-effort.
        if self.credential_fingerprint_mismatch() {
            let _ = remove_file_durable(&self.auth.credential_path);
            return Err(ConnectError::Other(CREDENTIAL_MALFORMED_MSG.into()));
        }
        Ok(token)
    }

    /// The fingerprint saved with a claim, if any. Read on its own so the
    /// credential check never nests the state lock.
    fn saved_token_fingerprint(&self) -> Option<String> {
        let raw = std::fs::read(&self.state_path).ok()?;
        let value: Value = serde_json::from_slice(&raw).ok()?;
        value
            .get(DEVICE_TOKEN_FINGERPRINT_KEY)
            .and_then(|v| v.as_str())
            .filter(|fingerprint| !fingerprint.is_empty())
            .map(str::to_string)
    }

    /// True only when a fingerprint is saved and it does not describe the
    /// device token on disk. A missing fingerprint (a claim whose state save
    /// failed, or a link made before fingerprints) is not a mismatch: that
    /// credential is reconciled with Connect instead. A saved fingerprint
    /// with no usable device token matches nothing, because no token can own
    /// the credential.
    fn credential_fingerprint_mismatch(&self) -> bool {
        let Some(saved) = self.saved_token_fingerprint() else {
            return false;
        };
        match self.device_token() {
            Ok(token) => device_token_fingerprint(&token) != saved,
            Err(_) => true,
        }
    }

    /// Record which device token owns the saved credential. Called whenever a
    /// claim or reconciliation binds this Luna; without it a credential and
    /// the state that describes it could not be matched up later.
    fn record_token_fingerprint(&self, state: &mut Value) {
        if let Ok(token) = self.device_token() {
            state[DEVICE_TOKEN_FINGERPRINT_KEY] = json!(device_token_fingerprint(&token));
        }
    }

    fn connect_state(&self, state: &Value, credential_valid: bool) -> ConnectState {
        // The credential is issued only after Connect has bound the device, and
        // `auth_token` has already refused one that does not belong to the
        // saved device token, so a valid credential wins over stale saved
        // state. A settled answer removes the credential before saving
        // unbound or revoked, so no live bearer outlives its label.
        if credential_valid {
            return ConnectState::Bound;
        }
        match state.get("state").and_then(|v| v.as_str()) {
            Some("unbound") => ConnectState::Unbound,
            Some("pairing") => ConnectState::Pairing,
            Some("revoked") => ConnectState::Revoked,
            Some("bound") => ConnectState::Bound,
            _ if state.get("bound").and_then(|v| v.as_bool()) == Some(true) => ConnectState::Bound,
            _ => ConnectState::Unbound,
        }
    }

    fn rejected(&self) -> bool {
        *self.auth.rejected.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn set_rejected(&self, rejected: bool) {
        *self.auth.rejected.lock().unwrap_or_else(|e| e.into_inner()) = rejected;
    }

    fn unreachable_message(&self) -> Option<&'static str> {
        if !self.poll_needed() {
            return None;
        }
        *self
            .auth
            .unreachable
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    fn clear_unreachable(&self) {
        *self
            .auth
            .unreachable
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
    }

    fn note_unreachable(&self, err: &ConnectError) {
        let message = match err {
            ConnectError::GatewayChallenge => CONNECT_CHALLENGED_MSG,
            ConnectError::NoPairing
            | ConnectError::PairingRejected
            | ConnectError::InvalidToken
            | ConnectError::Revoked
            | ConnectError::Unbound => return,
            _ => CONNECT_UNREACHABLE_MSG,
        };
        *self
            .auth
            .unreachable
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(message);
    }

    fn pairing_error(&self) -> Option<String> {
        self.auth
            .pairing_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn tunnel_error_message(&self) -> Option<String> {
        if !self.is_connect_active() {
            return None;
        }
        self.tunnel_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub(super) fn set_tunnel_error(&self, message: &'static str) {
        *self.tunnel_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(message.to_string());
    }

    pub(super) fn clear_tunnel_error(&self) {
        *self.tunnel_error.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    fn call_device_status(&self, token: &str) -> Result<Value, ConnectError> {
        self.call_json_status_within(
            "GET",
            "/api/v1/status",
            Some(token),
            None,
            CONNECT_HTTP_TIMEOUT,
        )
    }

    fn call_json_status_within(
        &self,
        method: &str,
        path: &str,
        key: Option<&str>,
        body: Option<Value>,
        timeout: Duration,
    ) -> Result<Value, ConnectError> {
        let connect_timeout = timeout.min(CONNECT_HTTP_CONNECT_TIMEOUT);
        let url = format!("{}{}", self.base_url.trim_end_matches('/'), path);
        let auth = key.map(|k| format!("Bearer {k}"));
        let result = match (method, body) {
            ("GET", _) => {
                let mut req = ureq::get(&url)
                    .config()
                    .http_status_as_error(false)
                    .timeout_global(Some(timeout))
                    .timeout_connect(Some(connect_timeout))
                    .build();
                if let Some(a) = auth {
                    req = req.header("Authorization", a);
                }
                if path == "/api/v1/status" && self.local_port > 0 {
                    req = req.header("X-Luna-Local-Port", self.local_port.to_string());
                }
                req.call()
            }
            ("POST", Some(body)) => {
                let mut req = ureq::post(&url)
                    .config()
                    .http_status_as_error(false)
                    .timeout_global(Some(timeout))
                    .timeout_connect(Some(connect_timeout))
                    .build();
                if let Some(a) = auth {
                    req = req.header("Authorization", a);
                }
                req.send_json(body)
            }
            ("POST", None) => {
                let mut req = ureq::post(&url)
                    .config()
                    .http_status_as_error(false)
                    .timeout_global(Some(timeout))
                    .timeout_connect(Some(connect_timeout))
                    .build();
                if let Some(a) = auth {
                    req = req.header("Authorization", a);
                }
                req.send(&[] as &[u8])
            }
            _ => return Err(ConnectError::Other("unsupported method".into())),
        };
        let mut response = match result {
            Ok(response) => response,
            Err(err) => return Err(map_transport_error(err)),
        };
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let cf_mitigated = response
            .headers()
            .get("cf-mitigated")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let body = response
            .body_mut()
            .with_config()
            .limit(MAX_REPLY_BYTES)
            .read_to_string()
            .unwrap_or_default();
        if path == "/api/v1/devices/pair/claim" {
            if matches!(status, 404 | 409) {
                return Err(ConnectError::NoPairing);
            }
            if matches!(status, 400 | 401 | 403 | 429) {
                if super::looks_like_cf_challenge(
                    status,
                    &content_type,
                    &body,
                    cf_mitigated.as_deref(),
                ) {
                    return Err(ConnectError::GatewayChallenge);
                }
                return Err(ConnectError::PairingRejected);
            }
        }
        if status == 401 {
            return Err(ConnectError::InvalidToken);
        }
        if status == 403 {
            return Err(classify_403(
                status,
                &content_type,
                &body,
                cf_mitigated.as_deref(),
            ));
        }
        if !(200..300).contains(&status) {
            return Err(map_transport_error(ureq::Error::StatusCode(status)));
        }
        if body.trim().is_empty() {
            return Ok(json!({}));
        }
        serde_json::from_str(&body).map_err(|_| {
            ConnectError::Other(
                "Luna Connect answered, but Luna could not use the reply. Luna will try again."
                    .into(),
            )
        })
    }

    pub(super) fn load(&self) -> Value {
        let _state = self.auth.state_mu.lock().unwrap_or_else(|e| e.into_inner());
        self.load_unlocked()
    }

    fn load_unlocked(&self) -> Value {
        let Ok(bytes) = std::fs::read(&self.state_path) else {
            return json!({ "base_url": self.base_url });
        };
        let Ok(mut value) = serde_json::from_slice::<Value>(&bytes) else {
            return json!({ "base_url": self.base_url });
        };
        if !value.is_object() {
            return json!({ "base_url": self.base_url });
        }
        if let Some(object) = value.as_object_mut() {
            // Hard cut: no permanent-token or first-user-secret state is read
            // or carried forward, even if an old file is still present.
            object.remove("device_token");
            object.remove("setup_secret");
            object.remove("first_user_secret");
        }
        value
    }

    pub(crate) fn save(&self, state: &Value) -> Result<(), ConnectError> {
        let _state = self.auth.state_mu.lock().unwrap_or_else(|e| e.into_inner());
        self.save_unlocked(state)
    }

    fn save_unlocked(&self, state: &Value) -> Result<(), ConnectError> {
        let mut clean = state.clone();
        if let Some(object) = clean.as_object_mut() {
            object.remove("device_token");
            object.remove("setup_secret");
            object.remove("first_user_secret");
        }
        let bytes = serde_json::to_vec(&clean).map_err(|_| {
            ConnectError::Other("Luna couldn't save its Luna Connect settings. Try again.".into())
        })?;
        write_private_file(&self.state_path, &bytes)
    }

    /// One read-modify-write under the Connect state lock. Status, backup
    /// payment state, pairing, and revocation all use this so a slower writer
    /// cannot restore a field that a newer transition removed.
    pub(super) fn update_state(&self, update: impl FnOnce(&mut Value)) -> Result<(), ConnectError> {
        let _state = self.auth.state_mu.lock().unwrap_or_else(|e| e.into_inner());
        let mut state = self.load_unlocked();
        update(&mut state);
        self.save_unlocked(&state)
    }
}

fn apply_remote_status(state: &mut Value, remote: &Value) {
    for key in ["hostname", "subdomain", "tunnel_token", "backup_sources"] {
        if let Some(value) = remote.get(key) {
            state[key] = value.clone();
        }
    }
    state["backup_unlocked"] = json!(
        remote
            .get("backup_unlocked")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
    );
    if let Some(ip) = remote.get("wan_ip").and_then(|v| v.as_str()) {
        state["wan_ip"] = json!(ip.trim());
    }
}

fn clear_bound_fields(state: &mut Value) {
    for key in [
        "hostname",
        "domain",
        "subdomain",
        "tunnel_token",
        "tunnel_active",
        "device_id",
        "wan_ip",
        "backup_unlocked",
        "backup_sources",
        "first_user_secret",
        "setup_secret",
        "device_token",
        DEVICE_TOKEN_FINGERPRINT_KEY,
    ] {
        state.as_object_mut().map(|object| object.remove(key));
    }
}

fn read_trimmed(path: &Path) -> Option<String> {
    std::fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// A private file written beside its target but not yet visible there. The
/// bytes are on disk, fsynced and mode `0600`; `commit` publishes them with one
/// atomic rename, and `discard` throws them away so the target stays as it was.
struct StagedFile {
    path: PathBuf,
    temp: PathBuf,
}

impl StagedFile {
    fn commit(self) -> Result<(), ConnectError> {
        let StagedFile { path, temp } = self;
        let commit = || -> std::io::Result<()> {
            std::fs::rename(&temp, &path)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
            }
            crate::datadir::sync_parent_directory(&path)?;
            Ok(())
        };
        let result = commit();
        if result.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        result.map_err(|_| {
            ConnectError::Other("Luna couldn't save its Luna Connect settings. Try again.".into())
        })
    }

    fn discard(self) {
        let _ = std::fs::remove_file(&self.temp);
    }
}

fn stage_private_file(path: &Path, bytes: &[u8]) -> Result<StagedFile, ConnectError> {
    let stage = || -> std::io::Result<StagedFile> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let temp = path.with_extension(format!(
            "tmp-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let result = (|| {
            let mut file = options.open(&temp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            Ok(StagedFile {
                path: path.to_path_buf(),
                temp: temp.clone(),
            })
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        result
    };
    stage().map_err(|_| {
        ConnectError::Other("Luna couldn't save its Luna Connect settings. Try again.".into())
    })
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<(), ConnectError> {
    stage_private_file(path, bytes)?.commit()
}

fn remove_file_durable(path: &Path) -> Result<(), ConnectError> {
    let remove = || -> std::io::Result<()> {
        match std::fs::remove_file(path) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err),
        }
        crate::datadir::sync_parent_directory(path)
    };
    remove().map_err(|_| {
        ConnectError::Other(
            "Luna couldn't finish saving its Luna Connect settings. Try again.".into(),
        )
    })
}

/// Crockford base32 without I, L, O, U.
const CROCKFORD: &[u8] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

pub(crate) fn normalize_device_token(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for c in raw.chars() {
        if matches!(c, '-' | ' ' | '_') {
            continue;
        }
        let c = c.to_ascii_uppercase();
        out.push(match c {
            'I' | 'L' => '1',
            'O' => '0',
            _ => c,
        });
    }
    out
}

pub(crate) fn is_device_token_format(token: &str) -> bool {
    token.len() == 20 && token.bytes().all(|b| CROCKFORD.contains(&b))
}

pub(crate) fn group_device_token(token: &str) -> String {
    token
        .as_bytes()
        .chunks(4)
        .map(|chunk| std::str::from_utf8(chunk).unwrap_or(""))
        .collect::<Vec<_>>()
        .join("-")
}

/// Blake3 of the normalized device token, in hex. `connect.json` can then say
/// which token a credential belongs to without holding the token itself: a
/// 20-character Crockford token is 100 bits, far too much to recover by
/// guessing.
pub(super) fn device_token_fingerprint(token: &str) -> String {
    blake3::hash(token.as_bytes()).to_hex().to_string()
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub(crate) fn is_auth_token_format(token: &str) -> bool {
    if token.is_empty() || token.contains('=') {
        return false;
    }
    URL_SAFE_NO_PAD
        .decode(token)
        .is_ok_and(|bytes| bytes.len() == 32 && URL_SAFE_NO_PAD.encode(bytes) == token)
}

#[cfg(test)]
pub fn is_idle(last_io_unix: i64, now_unix: i64) -> bool {
    now_unix.saturating_sub(last_io_unix) >= 30
}

pub fn detect_public_ip_fallback() -> Option<std::net::IpAddr> {
    if cfg!(test) {
        return None;
    }
    const URLS: &[&str] = &["https://api64.ipify.org", "https://icanhazip.com"];
    for url in URLS {
        let resp = ureq::get(*url)
            .config()
            .timeout_global(Some(Duration::from_secs(3)))
            .timeout_connect(Some(Duration::from_secs(2)))
            .build()
            .call();
        if let Ok(mut response) = resp
            && let Ok(text) = response
                .body_mut()
                .with_config()
                .limit(MAX_REPLY_BYTES)
                .read_to_string()
            && let Ok(ip) = text.trim().parse::<std::net::IpAddr>()
        {
            return Some(ip);
        }
    }
    None
}

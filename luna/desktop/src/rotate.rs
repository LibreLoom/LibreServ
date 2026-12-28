//! Bearer-token rotation state for Luna Desktop.
//!
//! Luna rotates a device token on first use of an enrollment code, every 24
//! hours, and on app start (with a server-enforced one-hour minimum spacing).
//! Every authenticated response can carry `X-Luna-Token-Rotation` with the new
//! token; the client replaces the stored token right away. A 401 means the
//! token is no longer usable and the app moves to the signed-out screen.
//!
//! Requests hold a small lock while they start and read the response headers,
//! so two worker threads never keep using a token the other just rotated.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use crate::session;

/// Request header asking Luna to rotate on this call when allowed.
pub const ROTATE_REQUEST_HEADER: &str = "X-Luna-Rotate-Token";
pub const ROTATE_REQUEST_VALUE: &str = "1";
/// Response header carrying the replacement token.
pub const TOKEN_ROTATION_HEADER: &str = "X-Luna-Token-Rotation";
/// Exact text shown when Luna stops accepting this app's token.
pub const SIGNED_OUT_MESSAGE: &str = "This app needs to sign in again.";

/// The active signed-in token for this process.
pub struct ActiveSession {
    /// Generation of this installed session. A response from an older session
    /// must never write its token back to the saved session.
    id: u64,
    base_url: String,
    username: Mutex<String>,
    token: Mutex<String>,
    signed_out: AtomicBool,
    reauth_pending: AtomicBool,
}

impl ActiveSession {
    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn token(&self) -> String {
        self.token.lock().map(|g| g.clone()).unwrap_or_default()
    }

    pub fn username(&self) -> String {
        self.username.lock().map(|g| g.clone()).unwrap_or_default()
    }

    pub fn set_username(&self, username: &str) {
        if let Ok(mut slot) = self.username.lock() {
            *slot = username.to_string();
        }
    }

    pub fn is_signed_out(&self) -> bool {
        self.signed_out.load(Ordering::SeqCst)
    }

    /// Store a rotated token and rewrite the saved session with it.
    pub fn apply_rotation(&self, old_token: &str, new_token: &str) {
        let new_token = new_token.trim();
        if new_token.is_empty() {
            return;
        }
        let username = {
            let mut slot = match self.token.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            // A response that raced with another rotation must not put the
            // older token back.
            if slot.as_str() != old_token && slot.as_str() != new_token {
                return;
            }
            if slot.as_str() == new_token {
                return;
            }
            *slot = new_token.to_string();
            self.username.lock().map(|g| g.clone()).unwrap_or_default()
        };
        // A response that lands after logout (or after a new sign-in) must
        // not resurrect the old session on disk.
        if !username.is_empty() && self.is_current() {
            let _ = session::save_token(&self.base_url, &username, new_token);
        }
    }

    fn is_current(&self) -> bool {
        ACTIVE
            .lock()
            .ok()
            .and_then(|slot| slot.as_ref().map(|active| active.id))
            == Some(self.id)
    }

    /// Record that Luna refused the token and queue the Reconnect screen.
    pub fn mark_signed_out(&self, token_used: &str) {
        let current = self.token();
        if current != token_used {
            // Another request already rotated it; the caller can retry.
            return;
        }
        self.signed_out.store(true, Ordering::SeqCst);
        if !self.reauth_pending.swap(true, Ordering::SeqCst) {
            session::clear();
        }
    }
}

static ACTIVE: Mutex<Option<Arc<ActiveSession>>> = Mutex::new(None);
static REQUEST_LOCK: Mutex<()> = Mutex::new(());
/// Bumped only when a new session is installed, so a delayed logout cleanup
/// can tell whether a fresh sign-in has taken over in the meantime.
static GENERATION: AtomicU64 = AtomicU64::new(0);

/// The installed-session generation. It changes only when `install` runs.
pub fn generation() -> u64 {
    GENERATION.load(Ordering::SeqCst)
}

/// Hold this around starting an authenticated request and reading its
/// response headers, then drop it before reading a streaming body.
pub fn request_lock() -> MutexGuard<'static, ()> {
    REQUEST_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

fn same_base(a: &str, b: &str) -> bool {
    a.trim_end_matches('/') == b.trim_end_matches('/')
}

/// Make `session` the active session for this process.
pub fn install(base_url: &str, username: &str, token: &str) -> Arc<ActiveSession> {
    let id = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let active = Arc::new(ActiveSession {
        id,
        base_url: base_url.trim_end_matches('/').to_string(),
        username: Mutex::new(username.to_string()),
        token: Mutex::new(token.to_string()),
        signed_out: AtomicBool::new(false),
        reauth_pending: AtomicBool::new(false),
    });
    if let Ok(mut slot) = ACTIVE.lock() {
        *slot = Some(active.clone());
    }
    active
}

/// Forget the active session (sign out or after an auth failure).
pub fn clear() {
    if let Ok(mut slot) = ACTIVE.lock() {
        *slot = None;
    }
}

pub fn active_for(base_url: &str) -> Option<Arc<ActiveSession>> {
    let slot = ACTIVE.lock().ok()?;
    let active = slot.as_ref()?;
    same_base(&active.base_url, base_url).then(|| active.clone())
}

/// The freshest token for `base_url`, falling back to the caller's copy when
/// no active session is registered (unit tests and one-off tools).
pub fn current_token(base_url: &str, fallback: &str) -> String {
    active_for(base_url)
        .map(|a| a.token())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

pub fn is_signed_out(base_url: &str) -> bool {
    active_for(base_url).is_some_and(|a| a.is_signed_out())
}

/// Apply a rotation header if one is present. Returns the new token.
pub fn apply_response_rotation(
    base_url: &str,
    token_used: &str,
    new_token: &str,
) -> Option<String> {
    let new_token = new_token.trim();
    if new_token.is_empty() {
        return None;
    }
    if let Some(active) = active_for(base_url) {
        active.apply_rotation(token_used, new_token);
    }
    Some(new_token.to_string())
}

/// Mark the active session signed out after a 401.
pub fn note_signed_out(base_url: &str, token_used: &str) {
    if let Some(active) = active_for(base_url) {
        active.mark_signed_out(token_used);
    }
}

/// Read `X-Luna-Token-Rotation` from any response.
pub fn rotation_header(headers: &ureq::http::HeaderMap) -> Option<String> {
    headers
        .get(TOKEN_ROTATION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

/// True once when a background request has just been refused with a 401.
pub fn take_reauth_signal() -> Option<String> {
    let active = ACTIVE.lock().ok()?.clone()?;
    if active.reauth_pending.swap(false, Ordering::SeqCst) {
        Some(active.base_url.clone())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::SessionData;

    #[test]
    fn rotation_updates_memory_and_saved_session() {
        let _g = session::test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        unsafe { std::env::set_var("LUNA_DESKTOP_DATA", dir.path()) };
        let base = "http://luna.test";
        session::save(&SessionData {
            base_url: base.into(),
            username: "max".into(),
            token: "old-tok".into(),
        })
        .unwrap();
        let active = install(base, "max", "old-tok");
        active.apply_rotation("old-tok", "new-tok");
        assert_eq!(active.token(), "new-tok");
        assert_eq!(session::load().unwrap().token, "new-tok");
        // A stale response with an older token cannot undo a newer rotation.
        active.apply_rotation("old-tok", "older-tok");
        assert_eq!(active.token(), "new-tok");
        clear();
        unsafe { std::env::remove_var("LUNA_DESKTOP_DATA") };
    }

    #[test]
    fn rotation_after_clear_does_not_resurrect_the_saved_session() {
        let _g = session::test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        unsafe { std::env::set_var("LUNA_DESKTOP_DATA", dir.path()) };
        let base = "http://luna.test";
        session::save(&SessionData {
            base_url: base.into(),
            username: "max".into(),
            token: "old-tok".into(),
        })
        .unwrap();
        let active = install(base, "max", "old-tok");
        clear();
        active.apply_rotation("old-tok", "new-tok");
        assert_eq!(session::load().unwrap().token, "old-tok");
        unsafe { std::env::remove_var("LUNA_DESKTOP_DATA") };
    }

    #[test]
    fn signed_out_sets_signal_and_clears_saved_session() {
        let _g = session::test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        unsafe { std::env::set_var("LUNA_DESKTOP_DATA", dir.path()) };
        let base = "http://luna.test";
        session::save(&SessionData {
            base_url: base.into(),
            username: "max".into(),
            token: "tok".into(),
        })
        .unwrap();
        let active = install(base, "max", "tok");
        active.mark_signed_out("tok");
        assert!(active.is_signed_out());
        assert!(session::load().is_none());
        assert_eq!(take_reauth_signal().as_deref(), Some(base));
        assert!(take_reauth_signal().is_none());
        clear();
        unsafe { std::env::remove_var("LUNA_DESKTOP_DATA") };
    }
}

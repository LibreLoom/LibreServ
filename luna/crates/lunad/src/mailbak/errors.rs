// Owned by task A2.

use axum::http::StatusCode;

/// A failure of the email backup, in words the person can act on.
///
/// One variant per code in the API contract (`ORCHESTRATE.md` 3.1), plus
/// [`MailbakError::Internal`] for failures Luna has no plain explanation for.
/// The sentence lives in the variant's `Display`, so the API, the wizard and
/// the `/status` problem all read the same text.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum MailbakError {
    /// The domain has no usable MX records, which usually means a typo.
    #[error("No mail servers found for {domain}. Check the address for typos.")]
    NoMailServers { domain: String },
    /// Proton Mail, which only lets email apps in through its own Bridge app.
    #[error(
        "Proton Mail can't be backed up here. Proton only lets email apps in through its own Bridge app."
    )]
    ProviderUnsupported,
    /// The connection or a read timed out, or the name did not resolve.
    #[error(
        "Could not reach {host}. Check the server address and port, and that this Luna is online."
    )]
    CannotReachServer { host: String },
    /// The server presented a chain Luna does not trust. The fingerprint lets
    /// the person trust this one certificate for this file, when the server is
    /// one they run themselves. A known provider's server never offers that
    /// bypass.
    #[error(
        "This server's certificate isn't from a company Luna trusts. If it is your own server, you can trust it."
    )]
    CertificateNotTrusted {
        fingerprint: String,
        can_trust: bool,
    },
    /// The server is reachable but says it cannot take a sign-in right now:
    /// too many attempts or connections, or its own temporary trouble. The
    /// credentials may be perfectly good, so the run is retried instead of
    /// stopping and asking the person for the password again.
    #[error("The mail server is not accepting sign-ins right now. Try again in a few minutes.")]
    ServerBusy,
    /// The server said NO to LOGIN.
    #[error(
        "The server said no. Check the password, and that it is an app password, not your usual one."
    )]
    SignInRefused,
    /// A Fastmail refusal, where a Basic plan has no email apps at all.
    #[error(
        "Fastmail said no. Check the app password; Fastmail Basic plans cannot use email apps at all."
    )]
    AppPasswordsOff,
    /// A Yahoo refusal, which almost always means an ordinary password.
    #[error("Yahoo said no. Use an app password, not your usual one; Yahoo's help page shows how.")]
    YahooUseAppPassword,
    /// The Microsoft token was revoked, expired, or never approved.
    #[error("Microsoft did not approve the sign-in. Go back and try a new code.")]
    TokenExpired,
    /// The Microsoft account that approved the code is not the one the setup
    /// is for, so the mail server refuses its token.
    #[error(
        "You signed in as {signed_in}, but this backup is for {address}. Sign in with {address}, or change the address to {signed_in}."
    )]
    MicrosoftAccountMismatch { signed_in: String, address: String },
    /// A route that needs a finished setup was called before it finished.
    #[error("Finish setting up this backup first.")]
    NotSetUp,
    /// The credential is missing (a moved or restored file) or was revoked.
    #[error("This backup needs to sign in again.")]
    NeedsReconnect,
    /// A sync or commit already holds the file.
    #[error("Luna is already working on this backup. Try again in a moment.")]
    Busy,
    /// The person pressed Stop while this run was working.
    #[error("This backup was stopped.")]
    Cancelled,
    /// The server answered one command with more bytes than Luna buffers.
    /// The run stops, but the caller records the batch as skipped and moves
    /// the folder's mark past it so the same batch is not retried forever.
    #[error("the mail server sent an answer larger than Luna accepts")]
    ReplyTooLarge,
    /// The backup asked for more entries or bytes in one pass than Luna
    /// reads. The work is deferred and picked up on a later pass.
    #[error("This email backup is larger than Luna reads in one pass.")]
    OverBudget,
    /// A failure Luna has no plain explanation for. The detail stays in
    /// `Display` for the log; [`MailbakError::message`] answers the person.
    #[error("{0}")]
    Internal(String),
}

impl MailbakError {
    /// The stable code the API sends and the web UI keys off.
    pub fn code(&self) -> &'static str {
        match self {
            Self::NoMailServers { .. } => "no_mail_servers",
            Self::ProviderUnsupported => "provider_unsupported",
            Self::CannotReachServer { .. } => "cannot_reach_server",
            Self::CertificateNotTrusted { .. } => "certificate_not_trusted",
            Self::ServerBusy => "server_busy",
            Self::SignInRefused => "sign_in_refused",
            Self::AppPasswordsOff => "app_passwords_off",
            Self::YahooUseAppPassword => "yahoo_use_app_password",
            Self::TokenExpired => "token_expired",
            Self::MicrosoftAccountMismatch { .. } => "microsoft_account_mismatch",
            Self::NotSetUp => "not_set_up",
            Self::NeedsReconnect => "needs_reconnect",
            Self::Busy => "busy",
            Self::Cancelled => "cancelled",
            Self::ReplyTooLarge | Self::OverBudget | Self::Internal(_) => "internal",
        }
    }

    /// The HTTP status the API answers with.
    pub fn status(&self) -> StatusCode {
        match self {
            Self::NoMailServers { .. } | Self::ProviderUnsupported => {
                StatusCode::UNPROCESSABLE_ENTITY
            }
            Self::MicrosoftAccountMismatch { .. } => StatusCode::UNPROCESSABLE_ENTITY,
            Self::CannotReachServer { .. } | Self::CertificateNotTrusted { .. } => {
                StatusCode::BAD_GATEWAY
            }
            Self::ServerBusy => StatusCode::SERVICE_UNAVAILABLE,
            Self::SignInRefused
            | Self::AppPasswordsOff
            | Self::YahooUseAppPassword
            | Self::TokenExpired => StatusCode::UNAUTHORIZED,
            Self::NotSetUp | Self::NeedsReconnect | Self::Busy | Self::Cancelled => {
                StatusCode::CONFLICT
            }
            Self::ReplyTooLarge | Self::OverBudget | Self::Internal(_) => {
                StatusCode::INTERNAL_SERVER_ERROR
            }
        }
    }

    /// The sentence the person reads, with the domain, host or provider
    /// already in it. Internal failures keep their detail in `Display` for the
    /// log and answer with a plain sentence here.
    pub fn message(&self) -> String {
        match self {
            Self::ReplyTooLarge | Self::OverBudget | Self::Internal(_) => {
                INTERNAL_ERROR_MSG.to_string()
            }
            Self::CertificateNotTrusted {
                can_trust: false, ..
            } => {
                "Luna could not verify this server. Check that this Luna is online and its date is right."
                    .to_string()
            }
            _ => self.to_string(),
        }
    }

    /// The refusal a NO to LOGIN becomes for this provider: Fastmail Basic
    /// cannot use email apps at all, and Yahoo treats an ordinary password as
    /// a request for an app password. Everyone else gets the password hint.
    pub fn sign_in_refused(provider: &str) -> Self {
        match provider {
            "fastmail" => Self::AppPasswordsOff,
            "yahoo" => Self::YahooUseAppPassword,
            _ => Self::SignInRefused,
        }
    }
}

/// What an internal failure says to the person; the log keeps the detail.
const INTERNAL_ERROR_MSG: &str = "Luna ran into a problem with this email backup. Try again, and if it keeps happening, restart Luna.";

impl From<rusqlite::Error> for MailbakError {
    fn from(e: rusqlite::Error) -> Self {
        Self::Internal(e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every variant, with the code and status from the contract.
    fn samples() -> [(MailbakError, &'static str, u16); 17] {
        [
            (
                MailbakError::NoMailServers {
                    domain: "chenfamily.example".into(),
                },
                "no_mail_servers",
                422,
            ),
            (
                MailbakError::ProviderUnsupported,
                "provider_unsupported",
                422,
            ),
            (
                MailbakError::CannotReachServer {
                    host: "imap.example".into(),
                },
                "cannot_reach_server",
                502,
            ),
            (
                MailbakError::CertificateNotTrusted {
                    fingerprint: "4F:A1".into(),
                    can_trust: true,
                },
                "certificate_not_trusted",
                502,
            ),
            (MailbakError::ServerBusy, "server_busy", 503),
            (MailbakError::SignInRefused, "sign_in_refused", 401),
            (MailbakError::AppPasswordsOff, "app_passwords_off", 401),
            (
                MailbakError::YahooUseAppPassword,
                "yahoo_use_app_password",
                401,
            ),
            (MailbakError::TokenExpired, "token_expired", 401),
            (
                MailbakError::MicrosoftAccountMismatch {
                    signed_in: "other@outlook.example".into(),
                    address: "maria@outlook.example".into(),
                },
                "microsoft_account_mismatch",
                422,
            ),
            (MailbakError::NotSetUp, "not_set_up", 409),
            (MailbakError::NeedsReconnect, "needs_reconnect", 409),
            (MailbakError::Busy, "busy", 409),
            (MailbakError::Cancelled, "cancelled", 409),
            (MailbakError::ReplyTooLarge, "internal", 500),
            (MailbakError::OverBudget, "internal", 500),
            (MailbakError::Internal("disk full".into()), "internal", 500),
        ]
    }

    #[test]
    fn every_variant_has_a_code_a_status_and_plain_text() {
        for (err, code, status) in samples() {
            assert_eq!(err.code(), code, "code for {err:?}");
            assert_eq!(err.status().as_u16(), status, "status for {err:?}");
            let message = err.message();
            assert!(!message.trim().is_empty(), "message for {err:?}");
            assert!(
                !message.contains('{') && !message.contains('}'),
                "placeholder left in {err:?}: {message}"
            );
            assert!(
                !message.contains("Couldn't do that"),
                "vague text for {err:?}: {message}"
            );
        }
    }

    #[test]
    fn the_contract_sentences_are_exact() {
        let no_servers = MailbakError::NoMailServers {
            domain: "chenfamily.example".into(),
        };
        assert_eq!(
            no_servers.message(),
            "No mail servers found for chenfamily.example. Check the address for typos."
        );
        let unreachable = MailbakError::CannotReachServer {
            host: "imap.example".into(),
        };
        assert_eq!(
            unreachable.message(),
            "Could not reach imap.example. Check the server address and port, and that this Luna is online."
        );
        assert_eq!(
            MailbakError::YahooUseAppPassword.message(),
            "Yahoo said no. Use an app password, not your usual one; Yahoo's help page shows how."
        );
    }

    #[test]
    fn the_account_mismatch_sentence_names_both_addresses() {
        let mismatch = MailbakError::MicrosoftAccountMismatch {
            signed_in: "other@outlook.example".into(),
            address: "maria@outlook.example".into(),
        };
        assert_eq!(
            mismatch.message(),
            "You signed in as other@outlook.example, but this backup is for maria@outlook.example. Sign in with maria@outlook.example, or change the address to other@outlook.example."
        );
    }

    #[test]
    fn a_refused_sign_in_uses_the_provider_sentence() {
        assert!(matches!(
            MailbakError::sign_in_refused("fastmail"),
            MailbakError::AppPasswordsOff
        ));
        assert!(matches!(
            MailbakError::sign_in_refused("yahoo"),
            MailbakError::YahooUseAppPassword
        ));
        assert!(matches!(
            MailbakError::sign_in_refused("gmail"),
            MailbakError::SignInRefused
        ));
    }

    #[test]
    fn database_errors_stay_internal() {
        let err = MailbakError::from(rusqlite::Error::QueryReturnedNoRows);
        assert!(matches!(err, MailbakError::Internal(_)));
        assert_eq!(err.code(), "internal");
        assert!(!err.message().is_empty());
    }
}

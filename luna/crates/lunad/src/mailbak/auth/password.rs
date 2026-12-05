//! Signing in with a password or an app password, and the credential both
//! sign-in paths leave behind.
//!
//! An app password and an ordinary mail server password take the same IMAP
//! road: the address and the secret go to `LOGIN`. Microsoft sign-in ends here
//! too, as a refresh token that the sync engine exchanges for an access token.
//! The rest of the feature passes [`Credential`] around, so it never has to
//! know which road was taken.
//!
//! Nothing here writes a file. The secret is stored by [`crate::secrets`] as a
//! 0600 file per backup, never inside the `.lunamailbak` file.

use std::fmt;

use zeroize::Zeroizing;

/// The kind written to a credential file for a password or app password. Both
/// are one IMAP `LOGIN` secret, so they share one kind.
const PASSWORD_KIND: &str = "password";

/// The kind written to a credential file for a Microsoft refresh token.
const MICROSOFT_REFRESH_KIND: &str = "microsoft_refresh";

/// The secret behind one finished sign-in.
///
/// The secret is zeroed when the credential is dropped, and the [`Debug`] text
/// hides it: a credential can end up in a log line by accident, a password
/// should not.
#[derive(Clone)]
pub enum Credential {
    /// An app password, or a generic mail server's ordinary password.
    Password(Zeroizing<String>),
    /// A Microsoft OAuth refresh token from the device-code sign-in.
    MicrosoftRefresh(Zeroizing<String>),
}

impl fmt::Debug for Credential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Password(_) => "Credential::Password(<hidden>)",
            Self::MicrosoftRefresh(_) => "Credential::MicrosoftRefresh(<hidden>)",
        })
    }
}

impl Credential {
    /// An ordinary password, kept exactly as typed: spaces can be part of it.
    pub fn password(password: &str) -> Self {
        Self::Password(Zeroizing::new(password.to_string()))
    }

    /// An app password. Providers show these in groups (`abcd efgh ijkl mnop`
    /// at Gmail) and only the letters are the secret, so the spaces people
    /// paste along are dropped. Hyphens stay: Apple shows its app-specific
    /// passwords with them and iCloud expects them.
    pub fn app_password(raw: &str) -> Self {
        let secret: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
        Self::Password(Zeroizing::new(secret))
    }

    /// A Microsoft refresh token from the device-code sign-in.
    pub fn microsoft_refresh(token: &str) -> Self {
        Self::MicrosoftRefresh(Zeroizing::new(token.to_string()))
    }

    /// Rebuild a credential from what its file held. The secret is moved, not
    /// copied, into the zeroizing buffer. `None` means the file names a kind
    /// this Luna does not know, so it must be signed in again.
    pub fn from_stored(kind: &str, secret: Zeroizing<String>) -> Option<Self> {
        match kind {
            PASSWORD_KIND => Some(Self::Password(secret)),
            MICROSOFT_REFRESH_KIND => Some(Self::MicrosoftRefresh(secret)),
            _ => None,
        }
    }

    /// The kind written to the credential file.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Password(_) => PASSWORD_KIND,
            Self::MicrosoftRefresh(_) => MICROSOFT_REFRESH_KIND,
        }
    }

    /// The secret itself, for the sign-in being made. Callers hand it to
    /// `LOGIN` or to the Microsoft refresh exchange; nothing logs or formats
    /// it.
    pub fn secret(&self) -> &str {
        match self {
            Self::Password(secret) | Self::MicrosoftRefresh(secret) => secret.as_str(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_app_password_loses_the_display_spaces_but_not_hyphens() {
        assert_eq!(
            Credential::app_password("abcd efgh ijkl mnop").secret(),
            "abcdefghijklmnop"
        );
        assert_eq!(
            Credential::app_password("  abcd\t efgh\nijkl mnop  ").secret(),
            "abcdefghijklmnop",
            "the grouping is display only, wherever the line breaks came from"
        );
        assert_eq!(
            Credential::app_password("abcd-efgh-ijkl-mnop").secret(),
            "abcd-efgh-ijkl-mnop",
            "Apple shows its app-specific passwords with hyphens"
        );
    }

    #[test]
    fn an_ordinary_password_keeps_its_spaces() {
        assert_eq!(
            Credential::password("correct horse battery staple").secret(),
            "correct horse battery staple"
        );
    }

    #[test]
    fn debug_never_prints_the_secret() {
        for credential in [
            Credential::password("hunter2"),
            Credential::app_password("abcd efgh ijkl mnop"),
            Credential::microsoft_refresh("refresh-token"),
        ] {
            let text = format!("{credential:?}");
            assert!(
                !text.contains("hunter2")
                    && !text.contains("abcdefghijklmnop")
                    && !text.contains("refresh-token"),
                "a credential printed its secret: {text}"
            );
            assert!(text.contains("<hidden>"), "{text}");
        }
    }

    #[test]
    fn stored_kinds_round_trip_and_unknown_kinds_are_refused() {
        let password =
            Credential::from_stored("password", Zeroizing::new("abcd".to_string())).unwrap();
        assert!(matches!(password, Credential::Password(_)));
        assert_eq!(password.kind(), "password");
        assert_eq!(password.secret(), "abcd");

        let token = Credential::from_stored(
            "microsoft_refresh",
            Zeroizing::new("refresh-token".to_string()),
        )
        .unwrap();
        assert!(matches!(token, Credential::MicrosoftRefresh(_)));
        assert_eq!(token.kind(), "microsoft_refresh");
        assert_eq!(token.secret(), "refresh-token");

        assert!(Credential::from_stored("cookie", Zeroizing::new("crumbs".to_string())).is_none());
    }
}

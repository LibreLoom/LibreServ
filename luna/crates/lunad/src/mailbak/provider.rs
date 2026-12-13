//! The built-in mail provider table.
//!
//! A provider is recognised from the domain's MX host (see [`crate::mailbak::dns`]),
//! never from the address itself: a custom domain hosted by Fastmail gets
//! Fastmail's server and sign-in method. Anything unrecognised falls back to
//! the generic provider, where the person enters the server details by hand.

/// How Luna signs in to a provider's IMAP server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SigninMethod {
    /// An app password made on the provider's site.
    AppPassword,
    /// Microsoft's device-code sign-in for Outlook.
    Microsoft,
    /// A normal password, used by the generic provider.
    Password,
}

impl SigninMethod {
    /// The value used in the setup, settings and status JSON.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AppPassword => "app_password",
            Self::Microsoft => "microsoft",
            Self::Password => "password",
        }
    }
}

/// One row of the provider table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Provider {
    /// Stable id stored in the file and sent as `provider` ("fastmail").
    pub id: &'static str,
    /// Name shown to people ("Fastmail").
    pub name: &'static str,
    /// IMAP server host. Empty for the generic provider, whose server is
    /// guessed (or entered) during setup.
    pub imap_host: &'static str,
    /// IMAP server port.
    pub imap_port: u16,
    /// How Luna signs in.
    pub signin: SigninMethod,
    /// The vendor's own page about app passwords, when it has one.
    pub help_url: Option<&'static str>,
    /// A warning about the sign-in method, shown before it is used.
    pub warning: Option<&'static str>,
    /// The provider cannot be used at all (Proton Mail).
    pub unsupported: bool,
}

/// The Gmail warning from the setup copy deck. Google may retire app
/// passwords, so the person is told what happens if it does.
pub const GMAIL_WARNING: &str = "App passwords need 2-step verification, and Google can stop allowing them. New mail then stops syncing, but everything already backed up stays.";

/// The ChatGPT fallback link. The prompt carries only the domain, never the
/// person's address.
const CHATGPT_HELP_PREFIX: &str =
    "https://chatgpt.com/?prompt=how%20to%20get%20imap%20app%20password%20";

/// IMAP port shared by every provider in the table.
const IMAP_TLS_PORT: u16 = 993;

const FASTMAIL: Provider = Provider {
    id: "fastmail",
    name: "Fastmail",
    imap_host: "imap.fastmail.com",
    imap_port: IMAP_TLS_PORT,
    signin: SigninMethod::AppPassword,
    help_url: Some("https://www.fastmail.help/hc/articles/360058752854"),
    warning: None,
    unsupported: false,
};

const GMAIL: Provider = Provider {
    id: "gmail",
    name: "Gmail",
    imap_host: "imap.gmail.com",
    imap_port: IMAP_TLS_PORT,
    signin: SigninMethod::AppPassword,
    help_url: Some("https://support.google.com/accounts/answer/185833"),
    warning: Some(GMAIL_WARNING),
    unsupported: false,
};

const ICLOUD: Provider = Provider {
    id: "icloud",
    name: "iCloud Mail",
    imap_host: "imap.mail.me.com",
    imap_port: IMAP_TLS_PORT,
    signin: SigninMethod::AppPassword,
    help_url: Some("https://support.apple.com/102654"),
    warning: None,
    unsupported: false,
};

const YAHOO: Provider = Provider {
    id: "yahoo",
    name: "Yahoo Mail",
    imap_host: "imap.mail.yahoo.com",
    imap_port: IMAP_TLS_PORT,
    signin: SigninMethod::AppPassword,
    help_url: Some("https://help.yahoo.com/kb/sln15241.html"),
    warning: None,
    unsupported: false,
};

const OUTLOOK: Provider = Provider {
    id: "outlook",
    name: "Outlook",
    imap_host: "outlook.office365.com",
    imap_port: IMAP_TLS_PORT,
    signin: SigninMethod::Microsoft,
    help_url: None,
    warning: None,
    unsupported: false,
};

const PROTON: Provider = Provider {
    id: "proton",
    name: "Proton Mail",
    imap_host: "",
    imap_port: IMAP_TLS_PORT,
    signin: SigninMethod::Password,
    help_url: None,
    warning: None,
    unsupported: true,
};

const GENERIC: Provider = Provider {
    id: "generic",
    name: "Other provider",
    imap_host: "",
    imap_port: IMAP_TLS_PORT,
    signin: SigninMethod::Password,
    help_url: None,
    warning: None,
    unsupported: false,
};

const PROVIDERS: [Provider; 7] = [FASTMAIL, GMAIL, ICLOUD, YAHOO, OUTLOOK, PROTON, GENERIC];

/// Match an MX host to a provider by its suffix.
///
/// Comparison ignores case and a trailing root dot. Unknown hosts, including
/// a domain that only has a null MX, get the generic provider; a mail filter
/// in front of a mailbox looks unknown too, and setup always lets the person
/// switch to generic.
///
/// Microsoft publishes two MX families: `*.mail.protection.outlook.com` for
/// a work mailbox and `*.olc.protection.outlook.com` for an outlook.com,
/// hotmail.com, live.com or msn.com address. Both end in
/// `.protection.outlook.com`, so one suffix covers them.
pub fn for_mx_host(host: &str) -> Provider {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();

    if host == "aspmx.l.google.com"
        || host.ends_with(".googlemail.com")
        || host.ends_with(".google.com")
    {
        GMAIL
    } else if host.ends_with(".protection.outlook.com") {
        OUTLOOK
    } else if host.ends_with(".messagingengine.com") {
        FASTMAIL
    } else if host.ends_with(".mail.icloud.com") {
        ICLOUD
    } else if host.ends_with(".yahoodns.net") || host.ends_with(".yahoo.com") {
        YAHOO
    } else if host.ends_with(".protonmail.ch") {
        PROTON
    } else {
        GENERIC
    }
}

/// Look a provider up by the id stored in the file ("fastmail").
pub fn by_id(id: &str) -> Option<Provider> {
    PROVIDERS.iter().copied().find(|provider| provider.id == id)
}

/// The provider whose built-in IMAP server this host is, when it is one of
/// the table's own servers. A certificate failure there is a network or clock
/// problem, not a self-hosted server, so Luna never offers to pin it.
pub fn known_host(host: &str) -> Option<Provider> {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    PROVIDERS
        .iter()
        .copied()
        .find(|provider| provider.imap_host.eq_ignore_ascii_case(&host))
}

/// The ChatGPT help link for an unknown provider.
///
/// Only the domain is used: if a full address is passed by mistake, just the
/// part after `@` is kept, so the link never carries the person's address.
/// Everything outside the URL unreserved set is percent-encoded.
pub fn chatgpt_help(provider_name: &str) -> String {
    let name = provider_name.trim();
    let domain = name.rsplit('@').next().unwrap_or(name);
    format!("{CHATGPT_HELP_PREFIX}{}", percent_encode(domain))
}

/// Percent-encode every byte outside `ALPHA / DIGIT / "-" / "." / "_" / "~"`.
fn percent_encode(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";

    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provider_id(host: &str) -> &'static str {
        for_mx_host(host).id
    }

    #[test]
    fn signin_values_match_the_api_contract() {
        assert_eq!(SigninMethod::AppPassword.as_str(), "app_password");
        assert_eq!(SigninMethod::Microsoft.as_str(), "microsoft");
        assert_eq!(SigninMethod::Password.as_str(), "password");

        let json = serde_json::to_string(&SigninMethod::AppPassword).expect("serialises");
        assert_eq!(json, "\"app_password\"");
        let json = serde_json::to_string(&SigninMethod::Microsoft).expect("serialises");
        assert_eq!(json, "\"microsoft\"");
        let json = serde_json::to_string(&SigninMethod::Password).expect("serialises");
        assert_eq!(json, "\"password\"");
    }

    #[test]
    fn built_in_server_hosts_are_known() {
        assert_eq!(known_host("imap.gmail.com").map(|p| p.id), Some("gmail"));
        assert_eq!(
            known_host("IMAP.FASTMAIL.COM.").map(|p| p.id),
            Some("fastmail")
        );
        assert!(known_host("mail.example.com").is_none());
        assert!(known_host("").is_none());
    }

    #[test]
    fn fastmail_mx_hosts_are_recognised() {
        assert_eq!(provider_id("in1-smtp.messagingengine.com"), "fastmail");
        assert_eq!(provider_id("in2-smtp.messagingengine.com."), "fastmail");
        assert_eq!(provider_id("IN1-SMTP.MESSAGINGENGINE.COM"), "fastmail");
    }

    #[test]
    fn gmail_mx_hosts_are_recognised() {
        assert_eq!(provider_id("aspmx.l.google.com"), "gmail");
        assert_eq!(provider_id("alt1.aspmx.l.google.com"), "gmail");
        assert_eq!(provider_id("gmail-smtp-in.l.googlemail.com"), "gmail");
        assert_eq!(provider_id("mail.google.com"), "gmail");
    }

    #[test]
    fn outlook_mx_hosts_are_recognised() {
        assert_eq!(
            provider_id("example-com.mail.protection.outlook.com"),
            "outlook"
        );
        // The consumer domains (outlook.com, hotmail.com, live.com, msn.com)
        // publish hosts under olc.protection.outlook.com instead.
        assert_eq!(
            provider_id("outlook-com.olc.protection.outlook.com"),
            "outlook"
        );
        assert_eq!(
            provider_id("hotmail-com.olc.protection.outlook.com."),
            "outlook"
        );
        assert_eq!(
            provider_id("OUTLOOK-COM.OLC.PROTECTION.OUTLOOK.COM"),
            "outlook"
        );
    }

    #[test]
    fn icloud_mx_hosts_are_recognised() {
        assert_eq!(provider_id("mx01.mail.icloud.com"), "icloud");
        assert_eq!(provider_id("mx.mail.icloud.com"), "icloud");
        assert_eq!(provider_id("imap.mail.icloud.com"), "icloud");
    }

    #[test]
    fn yahoo_mx_hosts_are_recognised() {
        assert_eq!(provider_id("mta5.am0.yahoodns.net"), "yahoo");
        assert_eq!(provider_id("mta1.mail.yahoo.com"), "yahoo");
    }

    #[test]
    fn proton_mx_hosts_are_recognised_and_unsupported() {
        assert_eq!(provider_id("mail.protonmail.ch"), "proton");
        assert_eq!(provider_id("mx01.protonmail.ch"), "proton");
        assert!(for_mx_host("mail.protonmail.ch").unsupported);
    }

    #[test]
    fn unknown_mx_hosts_fall_back_to_generic() {
        assert_eq!(provider_id("mail.example.test"), "generic");
        assert_eq!(provider_id(""), "generic");
        // A suffix match must sit on a label boundary.
        assert_eq!(provider_id("notgoogle.com"), "generic");
        assert_eq!(provider_id("google.com.evil.test"), "generic");
        assert_eq!(provider_id("yahoo.com.evil.test"), "generic");
        assert_eq!(provider_id("protection.outlook.com.evil.test"), "generic");
        assert!(!for_mx_host("mail.example.test").unsupported);
    }

    #[test]
    fn only_proton_is_unsupported() {
        for provider in PROVIDERS {
            assert_eq!(
                provider.unsupported,
                provider.id == "proton",
                "{} has the wrong unsupported flag",
                provider.id
            );
        }
    }

    #[test]
    fn servers_use_the_contracted_hosts_and_port() {
        let expected = [
            ("fastmail", "imap.fastmail.com"),
            ("gmail", "imap.gmail.com"),
            ("icloud", "imap.mail.me.com"),
            ("yahoo", "imap.mail.yahoo.com"),
            ("outlook", "outlook.office365.com"),
        ];
        for (id, host) in expected {
            let provider = by_id(id).expect("provider is in the table");
            assert_eq!(provider.imap_host, host);
            assert_eq!(provider.imap_port, 993);
        }
    }

    #[test]
    fn app_password_providers_have_a_vendor_help_page() {
        let expected = [
            (
                "fastmail",
                "https://www.fastmail.help/hc/articles/360058752854",
            ),
            ("gmail", "https://support.google.com/accounts/answer/185833"),
            ("icloud", "https://support.apple.com/102654"),
            ("yahoo", "https://help.yahoo.com/kb/sln15241.html"),
        ];
        for (id, url) in expected {
            let provider = by_id(id).expect("provider is in the table");
            assert_eq!(provider.signin, SigninMethod::AppPassword);
            assert_eq!(provider.help_url, Some(url));
        }
        assert_eq!(
            by_id("outlook").expect("provider is in the table").help_url,
            None
        );
    }

    #[test]
    fn gmail_carries_the_copy_deck_warning() {
        assert_eq!(
            by_id("gmail").expect("provider is in the table").warning,
            Some(GMAIL_WARNING)
        );
        assert!(GMAIL_WARNING.contains("Google can stop allowing them"));
        for id in [
            "fastmail", "icloud", "yahoo", "outlook", "generic", "proton",
        ] {
            assert_eq!(
                by_id(id).expect("provider is in the table").warning,
                None,
                "{id} should not have a warning"
            );
        }
    }

    #[test]
    fn ids_are_unique_and_looked_up() {
        for (index, provider) in PROVIDERS.iter().enumerate() {
            assert_eq!(
                by_id(provider.id),
                Some(*provider),
                "{} does not round-trip",
                provider.id
            );
            assert!(
                !PROVIDERS[..index]
                    .iter()
                    .any(|other| other.id == provider.id),
                "duplicate provider id {}",
                provider.id
            );
        }
        assert_eq!(by_id("not-a-provider"), None);
    }

    #[test]
    fn chatgpt_help_uses_only_the_domain() {
        assert_eq!(
            chatgpt_help("maria@chenfamily.example"),
            "https://chatgpt.com/?prompt=how%20to%20get%20imap%20app%20password%20chenfamily.example"
        );
        assert_eq!(
            chatgpt_help("chenfamily.example"),
            "https://chatgpt.com/?prompt=how%20to%20get%20imap%20app%20password%20chenfamily.example"
        );
        assert!(!chatgpt_help("maria@chenfamily.example").contains('@'));
    }

    #[test]
    fn chatgpt_help_percent_encodes_the_name() {
        assert_eq!(
            chatgpt_help("my host.example"),
            "https://chatgpt.com/?prompt=how%20to%20get%20imap%20app%20password%20my%20host.example"
        );
        let link = chatgpt_help("mail.example/?a=b");
        assert!(link.ends_with("mail.example%2F%3Fa%3Db"));
        assert!(!link.contains(' '));
    }
}

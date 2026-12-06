// Owned by task B4.
//! TLS for the IMAP client.
//!
//! There are two ways to trust a mail server. Every ordinary provider is
//! covered by the public root list ([`TlsPolicy::WebPki`]). A server the
//! person set up themselves may use a certificate no public root signed, so
//! the wizard can offer to trust that one certificate by its SHA-256
//! fingerprint ([`TlsPolicy::PinnedFingerprint`]).
//!
//! A failed check still records the fingerprint the server presented: the
//! wizard shows it and the person decides whether to trust the certificate.
//! That value is a SHA-256 of the DER certificate, written as uppercase hex
//! pairs separated by colons, for example `4F:A1:9C:E2:...`.

use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpStream, ToSocketAddrs};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{
    ClientConfig, ClientConnection, DigitallySignedStruct, Error as TlsError, RootCertStore,
    SignatureScheme, StreamOwned,
};
use sha2::{Digest, Sha256};

use crate::mailbak::errors::MailbakError;

/// A read or write that stalls for this long means the server is gone.
pub const READ_TIMEOUT: Duration = Duration::from_secs(60);

/// Which certificate the server is allowed to present.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TlsPolicy {
    /// The certificate must chain to a root in the public list Luna ships.
    WebPki,
    /// Trust the one certificate with this SHA-256 fingerprint, whether or not
    /// a public root signed it. The person chose this in the setup wizard.
    PinnedFingerprint(String),
}

/// A TLS connection to a mail server.
#[derive(Debug)]
pub struct TlsStream {
    inner: StreamOwned<ClientConnection, TcpStream>,
}

impl TlsStream {
    /// Connect to `host:port` and complete the TLS handshake.
    ///
    /// `connect_timeout` bounds the TCP connect. The handshake and every later
    /// read or write may take up to [`READ_TIMEOUT`]. A certificate that is
    /// not trusted returns [`MailbakError::CertificateNotTrusted`] with the
    /// fingerprint the server presented; every other connection failure is
    /// [`MailbakError::CannotReachServer`].
    pub fn connect(
        host: &str,
        port: u16,
        policy: &TlsPolicy,
        connect_timeout: Duration,
    ) -> Result<Self, MailbakError> {
        let socket = open_socket(host, port, connect_timeout)?;
        let recorded = Arc::new(Mutex::new(None));
        let config = client_config(policy, Arc::clone(&recorded))?;
        let server_name = ServerName::try_from(host.to_owned()).map_err(|err| {
            tracing::debug!(host = %host, error = %err, "IMAP server name is not valid");
            MailbakError::CannotReachServer {
                host: host.to_string(),
            }
        })?;
        let connection = ClientConnection::new(Arc::new(config), server_name).map_err(|err| {
            tracing::debug!(host = %host, error = %err, "TLS client could not start");
            MailbakError::CannotReachServer {
                host: host.to_string(),
            }
        })?;
        let mut stream = StreamOwned::new(connection, socket);
        complete_handshake(&mut stream, host, &recorded)?;
        Ok(Self { inner: stream })
    }

    /// Say goodbye to TLS and close the socket. Errors are ignored: the socket
    /// is going away either way.
    pub(crate) fn close(&mut self) {
        self.inner.conn.send_close_notify();
        let _ = self.inner.flush();
        let _ = self.inner.sock.shutdown(Shutdown::Both);
    }
}

impl Read for TlsStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.inner.read(buf)
    }
}

impl Write for TlsStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.inner.write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// The certificate fingerprint as the wizard shows it: SHA-256 over the DER
/// certificate, uppercase hex pairs joined by colons.
pub fn certificate_fingerprint(certificate: &[u8]) -> String {
    use std::fmt::Write as _;

    let digest = Sha256::digest(certificate);
    let mut out = String::with_capacity(digest.len() * 3 - 1);
    for (index, byte) in digest.iter().enumerate() {
        if index > 0 {
            out.push(':');
        }
        let _ = write!(out, "{byte:02X}");
    }
    out
}

/// The same fingerprint with case, colons and spaces ignored, for comparing
/// what the person typed or copied against what the server presented.
fn normalize_fingerprint(value: &str) -> String {
    value
        .chars()
        .filter(|ch| ch.is_ascii_hexdigit())
        .map(|ch| ch.to_ascii_uppercase())
        .collect()
}

fn open_socket(
    host: &str,
    port: u16,
    connect_timeout: Duration,
) -> Result<TcpStream, MailbakError> {
    let addrs = (host, port)
        .to_socket_addrs()
        .map_err(|err| unreachable(host, &err))?;
    let mut last_error = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, connect_timeout) {
            Ok(socket) => return prepare_socket(socket, host),
            Err(err) => last_error = Some(err),
        }
    }
    let err = last_error.unwrap_or_else(|| io::Error::other("the name has no addresses"));
    Err(unreachable(host, &err))
}

fn prepare_socket(socket: TcpStream, host: &str) -> Result<TcpStream, MailbakError> {
    socket
        .set_nodelay(true)
        .map_err(|err| unreachable(host, &err))?;
    socket
        .set_read_timeout(Some(READ_TIMEOUT))
        .map_err(|err| unreachable(host, &err))?;
    socket
        .set_write_timeout(Some(READ_TIMEOUT))
        .map_err(|err| unreachable(host, &err))?;
    Ok(socket)
}

fn complete_handshake(
    stream: &mut StreamOwned<ClientConnection, TcpStream>,
    host: &str,
    recorded: &Mutex<Option<String>>,
) -> Result<(), MailbakError> {
    match stream.conn.complete_io(&mut stream.sock) {
        Ok(_) => Ok(()),
        Err(err) => Err(handshake_error(host, &err, recorded)),
    }
}

fn handshake_error(host: &str, err: &io::Error, recorded: &Mutex<Option<String>>) -> MailbakError {
    let certificate_error = err
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<TlsError>())
        .is_some_and(|tls| matches!(tls, TlsError::InvalidCertificate(_)));
    if certificate_error {
        let fingerprint = recorded_fingerprint(recorded).unwrap_or_default();
        tracing::debug!(
            host = %host,
            fingerprint = %fingerprint,
            error = %err,
            "IMAP server certificate was not trusted"
        );
        return MailbakError::CertificateNotTrusted {
            fingerprint,
            can_trust: true,
        };
    }
    unreachable(host, err)
}

fn unreachable(host: &str, err: &io::Error) -> MailbakError {
    tracing::debug!(host = %host, error = %err, "IMAP TLS connection failed");
    MailbakError::CannotReachServer {
        host: host.to_string(),
    }
}

fn recorded_fingerprint(recorded: &Mutex<Option<String>>) -> Option<String> {
    recorded
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

fn record(recorded: &Mutex<Option<String>>, fingerprint: &str) {
    *recorded
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(fingerprint.to_string());
}

fn client_config(
    policy: &TlsPolicy,
    recorded: Arc<Mutex<Option<String>>>,
) -> Result<ClientConfig, MailbakError> {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let verifier: Arc<dyn ServerCertVerifier> = match policy {
        TlsPolicy::WebPki => {
            let roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            let inner =
                WebPkiServerVerifier::builder_with_provider(Arc::new(roots), Arc::clone(&provider))
                    .build()
                    .map_err(|err| MailbakError::Internal(format!("TLS trust store: {err}")))?;
            Arc::new(TrustRecordingVerifier {
                inner,
                recorded,
                provider: Arc::clone(&provider),
            })
        }
        TlsPolicy::PinnedFingerprint(fingerprint) => Arc::new(PinnedVerifier {
            expected: normalize_fingerprint(fingerprint),
            recorded,
            provider: Arc::clone(&provider),
        }),
    };
    let builder = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|err| MailbakError::Internal(format!("TLS setup: {err}")))?;
    Ok(builder
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth())
}

/// Verify against the public roots, but write down the fingerprint first so a
/// refusal can tell the person which certificate to trust.
#[derive(Debug)]
struct TrustRecordingVerifier {
    inner: Arc<WebPkiServerVerifier>,
    recorded: Arc<Mutex<Option<String>>>,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for TrustRecordingVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        record(
            &self.recorded,
            &certificate_fingerprint(end_entity.as_ref()),
        );
        self.inner
            .verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now)
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// Trust exactly one certificate, whatever signed it. The fingerprint is the
/// identity, so the chain, the name and the expiry date do not decide.
#[derive(Debug)]
struct PinnedVerifier {
    expected: String,
    recorded: Arc<Mutex<Option<String>>>,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for PinnedVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        let actual = certificate_fingerprint(end_entity.as_ref());
        record(&self.recorded, &actual);
        if normalize_fingerprint(&actual) == self.expected {
            Ok(ServerCertVerified::assertion())
        } else {
            tracing::debug!(
                expected = %self.expected,
                actual = %actual,
                "IMAP server certificate does not match the trusted fingerprint"
            );
            Err(TlsError::General(
                "the server's certificate does not match the trusted fingerprint".to_string(),
            ))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The SHA-256 of "abc", a value every SHA-256 implementation agrees on.
    const ABC_FINGERPRINT: &str = "BA:78:16:BF:8F:01:CF:EA:41:41:40:DE:5D:AE:22:23:\
                                   B0:03:61:A3:96:17:7A:9C:B4:10:FF:61:F2:00:15:AD";

    fn pinned(expected: &str) -> (PinnedVerifier, Arc<Mutex<Option<String>>>) {
        let recorded = Arc::new(Mutex::new(None));
        let verifier = PinnedVerifier {
            expected: normalize_fingerprint(expected),
            recorded: Arc::clone(&recorded),
            provider: Arc::new(rustls::crypto::aws_lc_rs::default_provider()),
        };
        (verifier, recorded)
    }

    #[test]
    fn fingerprints_look_like_the_wizards_value() {
        assert_eq!(certificate_fingerprint(b"abc"), ABC_FINGERPRINT);
        assert_eq!(certificate_fingerprint(b"").len(), 95);
    }

    #[test]
    fn fingerprints_compare_ignoring_case_colons_and_spaces() {
        assert_eq!(
            normalize_fingerprint("ba:78:16:bf"),
            normalize_fingerprint("BA 78 16 BF")
        );
        assert_eq!(
            normalize_fingerprint(ABC_FINGERPRINT),
            normalize_fingerprint(&ABC_FINGERPRINT.to_ascii_lowercase().replace(':', ""))
        );
    }

    #[test]
    fn a_pinned_certificate_is_accepted_only_by_its_fingerprint() {
        let (verifier, recorded) = pinned(ABC_FINGERPRINT);
        let name = ServerName::try_from("mail.chenfamily.example").unwrap();
        let now = UnixTime::since_unix_epoch(Duration::from_secs(0));

        let abc = CertificateDer::from(b"abc".as_slice());
        assert!(
            verifier
                .verify_server_cert(&abc, &[], &name, &[], now)
                .is_ok()
        );
        assert_eq!(
            recorded_fingerprint(&recorded),
            Some(ABC_FINGERPRINT.to_string())
        );

        let other = CertificateDer::from(b"another certificate".as_slice());
        assert!(
            verifier
                .verify_server_cert(&other, &[], &name, &[], now)
                .is_err()
        );
        assert_eq!(
            recorded_fingerprint(&recorded),
            Some(certificate_fingerprint(b"another certificate"))
        );
    }

    #[test]
    fn a_pinned_fingerprint_survives_the_way_people_paste_it() {
        let pasted = ABC_FINGERPRINT.to_ascii_lowercase().replace(':', " ");
        let (verifier, _recorded) = pinned(&pasted);
        let name = ServerName::try_from("mail.chenfamily.example").unwrap();
        let now = UnixTime::since_unix_epoch(Duration::from_secs(0));
        let abc = CertificateDer::from(b"abc".as_slice());
        assert!(
            verifier
                .verify_server_cert(&abc, &[], &name, &[], now)
                .is_ok()
        );
    }

    #[test]
    fn the_default_client_negotiates_mlkem768() {
        // Assert the provider's default group order, not a group picked by
        // hand: losing `prefer-post-quantum` (or a provider regression) must
        // make this fail.
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();

        let certified = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
        let cert_der = certified.cert.der().clone();
        let key_der =
            rustls::pki_types::PrivatePkcs8KeyDer::from(certified.signing_key.serialize_der());

        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let server_config = rustls::ServerConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![cert_der.clone()], key_der.into())
            .unwrap();

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            sock.set_read_timeout(Some(Duration::from_secs(10)))
                .unwrap();
            let mut conn = rustls::ServerConnection::new(Arc::new(server_config)).unwrap();
            while conn.is_handshaking() {
                if conn.complete_io(&mut sock).is_err() {
                    break;
                }
            }
        });

        let policy = TlsPolicy::PinnedFingerprint(certificate_fingerprint(cert_der.as_ref()));
        let config = client_config(&policy, Arc::new(Mutex::new(None))).unwrap();
        let mut client =
            ClientConnection::new(Arc::new(config), ServerName::try_from("localhost").unwrap())
                .unwrap();
        let mut sock = std::net::TcpStream::connect(addr).unwrap();
        sock.set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        while client.is_handshaking() {
            client.complete_io(&mut sock).unwrap();
        }
        assert_eq!(
            client
                .negotiated_key_exchange_group()
                .map(|group| group.name()),
            Some(rustls::NamedGroup::X25519MLKEM768)
        );
        server.join().unwrap();
    }
}

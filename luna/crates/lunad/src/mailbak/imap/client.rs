// Owned by task B4.
//! The IMAP client the sync engine drives.
//!
//! Blocking I/O over TLS, with the wire parsing done by [`super::wire`]. The
//! client owns one connection and speaks one command at a time: every method
//! writes a command, reads until the server's tagged reply, and returns the
//! parsed values. Untagged lines that arrive in between (`EXISTS`,
//! `UIDVALIDITY`, `FETCH`) are part of the reply.
//!
//! Timeouts are per socket operation: the TCP connect is bounded by the
//! `timeout` passed to [`Client::connect`], and every later read or write by
//! [`READ_TIMEOUT`]. A stalled server becomes `cannot_reach_server`, never a
//! hang.
//!
//! Message literals above [`super::wire::MAX_LITERAL`] are discarded by the
//! reader, and the FETCH that carried one is left out of the result with a
//! logged reason: the sync engine will try the message again on a later run.

use std::collections::VecDeque;
use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD};
use tracing::{debug, warn};

use super::tls::{TlsPolicy, TlsStream};
use super::wire::{self, Fetch, Folder, LiteralReader, Response, Status, WireEvent};
use crate::mailbak::errors::MailbakError;

pub use super::tls::READ_TIMEOUT;

/// The TCP connect timeout the setup test uses. The wizard's own route
/// decides; this is the default the client documents.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// How many untagged lines one reply may hold. A large account's `LIST` is
/// big, but nowhere near this; a server that keeps talking is cut off.
const MAX_REPLY_LINES: usize = 10_000;

/// How many literal bytes one reply may buffer. A FETCH batch is allowed to be
/// large, so this is generous, but past it the answer is refused instead of
/// growing until the box swaps.
const MAX_REPLY_BYTES: usize = 256 * 1024 * 1024;

/// The reply cap for this box: the 2 GiB reference profile keeps the generous
/// ceiling, while smaller boxes scale the buffered reply to free memory so a
/// mail backup cannot consume the whole machine.
fn reply_byte_cap() -> usize {
    const MIB: u64 = 1024 * 1024;
    let m = crate::budget::meminfo();
    if m.total_bytes >= 1536 * MIB {
        MAX_REPLY_BYTES
    } else {
        (m.available_bytes / 4).clamp(16 * MIB, MAX_REPLY_BYTES as u64) as usize
    }
}

/// The byte stream an IMAP client talks over.
///
/// Production passes a [`TlsStream`]. The unit tests pass a plain
/// [`TcpStream`] connected to a scripted server, so the protocol logic can be
/// exercised without a certificate.
pub trait Transport: Read + Write {
    /// Close both directions. The client calls this after `LOGOUT`.
    fn shutdown(&mut self);
}

impl Transport for TcpStream {
    fn shutdown(&mut self) {
        let _ = TcpStream::shutdown(self, Shutdown::Both);
    }
}

impl Transport for TlsStream {
    fn shutdown(&mut self) {
        self.close();
    }
}

/// What `EXAMINE` reports about one folder.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Mailbox {
    /// Messages in the folder right now.
    pub exists: u32,
    /// Changes whenever the server renumbers the folder; a new value means
    /// the stored UIDs cannot be used any more.
    pub uidvalidity: u32,
    /// The UID the server expects to hand out next.
    pub uidnext: u32,
}

/// One connection to one IMAP server.
#[derive(Debug)]
pub struct Client<T: Transport> {
    transport: T,
    host: String,
    reader: LiteralReader,
    events: VecDeque<WireEvent>,
    tag: u32,
    greeting_done: bool,
    /// Reply bytes this connection may buffer; sized from memory on attach.
    reply_cap: usize,
}

impl Client<TlsStream> {
    /// Open a TLS connection to `host:port`.
    ///
    /// The greeting is read by the first command, so a server that hangs up
    /// straight away reports the failure on [`Client::login`].
    pub fn connect(
        host: &str,
        port: u16,
        tls_policy: &TlsPolicy,
        timeout: Duration,
    ) -> Result<Self, MailbakError> {
        let stream = TlsStream::connect(host, port, tls_policy, timeout)?;
        Ok(Self::attach(host, stream))
    }
}

impl<T: Transport> Client<T> {
    /// Wrap an already-connected stream. The unit tests and the setup test use
    /// this with a plain socket; production uses [`Client::connect`].
    pub fn attach(host: impl Into<String>, transport: T) -> Self {
        Self {
            transport,
            host: host.into(),
            reader: LiteralReader::new(),
            events: VecDeque::new(),
            tag: 0,
            greeting_done: false,
            reply_cap: reply_byte_cap(),
        }
    }

    /// Sign in with a user name and password.
    ///
    /// A `NO` becomes [`MailbakError::SignInRefused`]; the setup route turns
    /// that into the provider's own sentence with
    /// [`MailbakError::sign_in_refused`]. A refusal the server describes as its
    /// own temporary trouble (too many attempts or connections, a temporary
    /// failure) becomes [`MailbakError::ServerBusy`] instead, so the run is
    /// retried and the person is not asked for a password that is still good.
    /// Both arguments travel as literals, so any character is safe.
    pub fn login(&mut self, user: &str, password: &str) -> Result<(), MailbakError> {
        let reply = self.command_parts(&[
            Part::Text("LOGIN "),
            Part::Literal(user.as_bytes()),
            Part::Text(" "),
            Part::Literal(password.as_bytes()),
        ])?;
        if reply.status.is_ok() {
            Ok(())
        } else if reply.status == Status::No {
            debug!(text = %reply.text, "IMAP LOGIN was refused");
            if refusal_is_temporary(&reply.text) {
                Err(MailbakError::ServerBusy)
            } else {
                Err(MailbakError::SignInRefused)
            }
        } else {
            Err(protocol("LOGIN", &reply))
        }
    }

    /// Sign in with a Microsoft token.
    ///
    /// `sasl` is the `user=<address>` plus `auth=Bearer <token>` payload built
    /// by the Microsoft sign-in module; it is base64-encoded here. A `NO`
    /// becomes [`MailbakError::TokenExpired`] because a refusal at this point
    /// means the token was revoked or ran out, unless the server says the
    /// refusal is temporary; then the run is retried instead of asking for a
    /// new code.
    pub fn authenticate_xoauth2(&mut self, sasl: &str) -> Result<(), MailbakError> {
        let encoded = STANDARD.encode(sasl.as_bytes()).into_bytes();
        let reply = self.command_with_continuation("AUTHENTICATE XOAUTH2", Some(encoded))?;
        if reply.status.is_ok() {
            Ok(())
        } else if reply.status == Status::No {
            debug!(text = %reply.text, "IMAP XOAUTH2 was refused");
            if refusal_is_temporary(&reply.text) {
                Err(MailbakError::ServerBusy)
            } else {
                Err(MailbakError::TokenExpired)
            }
        } else {
            Err(protocol("AUTHENTICATE XOAUTH2", &reply))
        }
    }

    /// The capabilities the server advertises, each upper-cased.
    pub fn capability(&mut self) -> Result<Vec<String>, MailbakError> {
        let reply = self.ok_command("CAPABILITY", "CAPABILITY")?;
        let mut capabilities = Vec::new();
        for line in reply.lines {
            if let Response::Untagged { kind, data } = wire::parse_line(&line.line)
                && kind == "CAPABILITY"
            {
                capabilities.extend(
                    String::from_utf8_lossy(&data)
                        .split_ascii_whitespace()
                        .map(|token| token.to_ascii_uppercase()),
                );
            }
        }
        Ok(capabilities)
    }

    /// Every folder on the account, including the ones the person did not
    /// select. A folder with the `\Noselect` attribute cannot be examined.
    pub fn list(&mut self) -> Result<Vec<Folder>, MailbakError> {
        let reply = self.ok_command("LIST \"\" \"*\"", "LIST")?;
        let mut folders = Vec::new();
        for line in reply.lines {
            if let Some(folder) = wire::parse_list(&line.line) {
                folders.push(folder);
            }
        }
        Ok(folders)
    }

    /// Open a folder read-only and read its message count and UID values.
    ///
    /// `folder` is the decoded name from [`Client::list`]; it is encoded back
    /// to modified UTF-7 for the wire.
    pub fn examine(&mut self, folder: &str) -> Result<Mailbox, MailbakError> {
        let name = quote(&encode_modified_utf7(folder))?;
        let reply = self.ok_command(&format!("EXAMINE {name}"), "EXAMINE")?;
        let mut mailbox = Mailbox::default();
        for line in reply.lines {
            match wire::parse_line(&line.line) {
                Response::Numbered { number, kind, .. } if kind == "EXISTS" => {
                    mailbox.exists = number
                }
                Response::Untagged { kind, data } if kind == "OK" => {
                    if let Some(value) = response_code(&data, "UIDVALIDITY") {
                        mailbox.uidvalidity = value;
                    }
                    if let Some(value) = response_code(&data, "UIDNEXT") {
                        mailbox.uidnext = value;
                    }
                }
                _ => {}
            }
        }
        Ok(mailbox)
    }

    /// Run a `UID SEARCH`. `query` is the part after `UID SEARCH`, for example
    /// `UID 100:*` or `ALL`. The answer is sorted and free of duplicates.
    pub fn uid_search(&mut self, query: &str) -> Result<Vec<u32>, MailbakError> {
        if !query
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b' ' | b':' | b'*'))
        {
            return Err(MailbakError::Internal(format!(
                "bad UID SEARCH query: {query}"
            )));
        }
        let reply = self.ok_command(&format!("UID SEARCH {query}"), "UID SEARCH")?;
        let mut uids = Vec::new();
        for line in reply.lines {
            uids.extend(wire::parse_search(&line.line));
        }
        uids.sort_unstable();
        uids.dedup();
        Ok(uids)
    }

    /// Fetch the headers the sync engine stores, for `uids`.
    ///
    /// `fields` are header names such as `DATE` or `MESSAGE-ID`; they are
    /// checked so they cannot break the command. An empty list fetches the
    /// whole header block instead.
    pub fn uid_fetch_headers(
        &mut self,
        uids: &[u32],
        fields: &[&str],
    ) -> Result<Vec<Fetch>, MailbakError> {
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        validate_header_fields(fields)?;
        let section = if fields.is_empty() {
            "HEADER".to_string()
        } else {
            format!("HEADER.FIELDS ({})", fields.join(" "))
        };
        let command = format!(
            "UID FETCH {} (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[{}])",
            uid_set(uids),
            section
        );
        let reply = self.ok_command(&command, "UID FETCH headers")?;
        Ok(fetches(reply))
    }

    /// Fetch whole messages with `BODY.PEEK[]`, so nothing is marked as seen.
    ///
    /// A message above the literal cap is left out of the answer with a logged
    /// reason; the caller sees fewer messages than it asked for.
    pub fn uid_fetch_body(&mut self, uids: &[u32]) -> Result<Vec<Fetch>, MailbakError> {
        Ok(self.uid_fetch_body_report(uids)?.fetched)
    }

    /// Fetch only `RFC822.SIZE` for `uids`, so the caller can group a body
    /// fetch by bytes before asking for the bodies themselves.
    pub fn uid_fetch_sizes(&mut self, uids: &[u32]) -> Result<Vec<(u32, u64)>, MailbakError> {
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let command = format!("UID FETCH {} (UID RFC822.SIZE)", uid_set(uids));
        let reply = self.ok_command(&command, "UID FETCH sizes")?;
        Ok(fetches(reply)
            .into_iter()
            .map(|fetch| (fetch.uid, fetch.size))
            .collect())
    }

    /// [`Self::uid_fetch_body`], plus the messages that were left out for being
    /// above the literal cap, so the caller can record that they are missing.
    pub fn uid_fetch_body_report(&mut self, uids: &[u32]) -> Result<BodyFetch, MailbakError> {
        if uids.is_empty() {
            return Ok(BodyFetch::default());
        }
        let command = format!("UID FETCH {} (UID RFC822.SIZE BODY.PEEK[])", uid_set(uids));
        let reply = self.ok_command(&command, "UID FETCH body")?;
        Ok(split_fetches(reply))
    }

    /// Fetch only the flags of `uids`, for refreshing a folder after a sync.
    pub fn uid_fetch_flags(&mut self, uids: &[u32]) -> Result<Vec<Fetch>, MailbakError> {
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let command = format!("UID FETCH {} (UID FLAGS)", uid_set(uids));
        let reply = self.ok_command(&command, "UID FETCH flags")?;
        Ok(fetches(reply))
    }

    /// Say goodbye and close the stream. A server that has already hung up is
    /// not an error: whatever was synced is kept.
    pub fn logout(mut self) {
        if let Err(err) = self.command("LOGOUT") {
            debug!(host = %self.host, error = %err, "IMAP logout failed");
        }
        self.transport.shutdown();
    }

    fn ok_command(&mut self, text: &str, what: &str) -> Result<Reply, MailbakError> {
        let reply = self.command(text)?;
        if reply.status.is_ok() {
            Ok(reply)
        } else {
            Err(protocol(what, &reply))
        }
    }

    fn command(&mut self, text: &str) -> Result<Reply, MailbakError> {
        self.command_with_continuation(text, None)
    }

    /// Send `text` as one line and read the tagged reply. When the server asks
    /// for more (`+`), `continuation` is sent once and every later request for
    /// more gets an empty line, which is how an XOAUTH2 refusal ends.
    fn command_with_continuation(
        &mut self,
        text: &str,
        continuation: Option<Vec<u8>>,
    ) -> Result<Reply, MailbakError> {
        self.ensure_greeting()?;
        let tag = self.next_tag();
        self.send(format!("{tag} {text}\r\n").as_bytes())?;
        self.read_reply(&tag, Vec::new(), continuation)
    }

    /// Send a command whose arguments are a mix of text and literals. Each
    /// literal waits for the server's continuation before its bytes go out.
    fn command_parts(&mut self, parts: &[Part<'_>]) -> Result<Reply, MailbakError> {
        self.ensure_greeting()?;
        let tag = self.next_tag();
        let mut lines = Vec::new();
        let mut out = Vec::with_capacity(64);
        out.extend_from_slice(tag.as_bytes());
        out.push(b' ');
        for part in parts {
            match part {
                Part::Text(text) => out.extend_from_slice(text.as_bytes()),
                Part::Literal(bytes) => {
                    out.extend_from_slice(format!("{{{}}}\r\n", bytes.len()).as_bytes());
                    self.send(&out)?;
                    out.clear();
                    if let Some(reply) = self.send_literal(&tag, &mut lines, bytes)? {
                        return Ok(reply);
                    }
                }
            }
        }
        out.extend_from_slice(b"\r\n");
        self.send(&out)?;
        self.read_reply(&tag, lines, None)
    }

    /// Write one literal once the server has asked for it. Returns a reply
    /// when the server refused the command before the literal arrived.
    fn send_literal(
        &mut self,
        tag: &str,
        lines: &mut Vec<ReplyLine>,
        bytes: &[u8],
    ) -> Result<Option<Reply>, MailbakError> {
        loop {
            match self.next_event()? {
                WireEvent::Line(line) => match wire::parse_line(&line) {
                    Response::Continuation { .. } => {
                        self.send(bytes)?;
                        return Ok(None);
                    }
                    Response::Tagged {
                        tag: reply_tag,
                        status,
                        text,
                    } if reply_tag == tag => {
                        return Ok(Some(Reply {
                            lines: std::mem::take(lines),
                            status,
                            text,
                        }));
                    }
                    _ => lines.push(ReplyLine::new(line)),
                },
                WireEvent::Literal(data) => attach_literal(lines, data),
                WireEvent::LiteralSkipped { len } => mark_skipped(lines, len),
            }
        }
    }

    fn read_reply(
        &mut self,
        tag: &str,
        mut lines: Vec<ReplyLine>,
        mut continuation: Option<Vec<u8>>,
    ) -> Result<Reply, MailbakError> {
        let mut bytes: usize = lines
            .iter()
            .map(|line| line.line.len() + line.literal.as_ref().map_or(0, Vec::len))
            .sum();
        loop {
            match self.next_event()? {
                WireEvent::Line(line) => match wire::parse_line(&line) {
                    Response::Tagged {
                        tag: reply_tag,
                        status,
                        text,
                    } if reply_tag == tag => {
                        return Ok(Reply {
                            lines,
                            status,
                            text,
                        });
                    }
                    Response::Continuation { .. } => match continuation.take() {
                        Some(bytes) => {
                            self.send(&bytes)?;
                            self.send(b"\r\n")?;
                        }
                        None => self.send(b"\r\n")?,
                    },
                    _ => {
                        bytes = bytes.saturating_add(line.len());
                        lines.push(ReplyLine::new(line));
                        if lines.len() > MAX_REPLY_LINES || bytes > self.reply_cap {
                            return Err(reply_too_large());
                        }
                    }
                },
                WireEvent::Literal(data) => {
                    bytes = bytes.saturating_add(data.len());
                    if bytes > self.reply_cap {
                        return Err(reply_too_large());
                    }
                    attach_literal(&mut lines, data);
                }
                // A literal this large was never buffered, so it does not
                // count against the reply; the sync records it as skipped.
                WireEvent::LiteralSkipped { len } => mark_skipped(&mut lines, len),
            }
        }
    }

    fn ensure_greeting(&mut self) -> Result<(), MailbakError> {
        if self.greeting_done {
            return Ok(());
        }
        self.greeting_done = true;
        match self.next_event()? {
            WireEvent::Line(line) => match wire::parse_line(&line) {
                Response::Untagged { kind, .. } if kind == "OK" || kind == "PREAUTH" => Ok(()),
                Response::Untagged { kind, data } if kind == "BYE" => {
                    debug!(
                        text = %String::from_utf8_lossy(&data),
                        "IMAP server said goodbye instead of greeting"
                    );
                    Err(MailbakError::CannotReachServer {
                        host: self.host.clone(),
                    })
                }
                other => Err(MailbakError::Internal(format!(
                    "unexpected IMAP greeting: {other:?}"
                ))),
            },
            other => Err(MailbakError::Internal(format!(
                "unexpected IMAP greeting: {other:?}"
            ))),
        }
    }

    fn next_tag(&mut self) -> String {
        self.tag += 1;
        format!("a{}", self.tag)
    }

    fn send(&mut self, bytes: &[u8]) -> Result<(), MailbakError> {
        self.transport
            .write_all(bytes)
            .map_err(|err| unreachable(&self.host, &err))?;
        self.transport
            .flush()
            .map_err(|err| unreachable(&self.host, &err))
    }

    fn next_event(&mut self) -> Result<WireEvent, MailbakError> {
        loop {
            if let Some(event) = self.events.pop_front() {
                return Ok(event);
            }
            let mut buf = [0u8; 16 * 1024];
            match self.transport.read(&mut buf) {
                Ok(0) => {
                    debug!(host = %self.host, "IMAP server closed the connection");
                    return Err(MailbakError::CannotReachServer {
                        host: self.host.clone(),
                    });
                }
                Ok(read) => {
                    let events = self
                        .reader
                        .feed(&buf[..read])
                        .map_err(|err| MailbakError::Internal(format!("IMAP response: {err}")))?;
                    self.events.extend(events);
                }
                Err(err) if err.kind() == ErrorKind::Interrupted => {}
                Err(err) => return Err(unreachable(&self.host, &err)),
            }
        }
    }
}

/// One piece of a command. Credentials travel as literals because a password
/// may hold any byte; atoms and quoted strings travel as text.
enum Part<'a> {
    Text(&'a str),
    Literal(&'a [u8]),
}

/// One untagged response line, plus the literal that followed it, if any.
struct ReplyLine {
    line: Vec<u8>,
    literal: Option<Vec<u8>>,
    skipped: Option<u64>,
}

impl ReplyLine {
    fn new(line: Vec<u8>) -> Self {
        Self {
            line,
            literal: None,
            skipped: None,
        }
    }
}

/// A command's untagged lines and its tagged completion.
struct Reply {
    lines: Vec<ReplyLine>,
    status: Status,
    text: String,
}

/// The refusal for a server that answers with more than one reply may hold.
fn reply_too_large() -> MailbakError {
    MailbakError::ReplyTooLarge
}

fn attach_literal(lines: &mut [ReplyLine], data: Vec<u8>) {
    match lines.last_mut() {
        Some(line) => line.literal = Some(data),
        None => debug!("IMAP literal arrived without a response line"),
    }
}

fn mark_skipped(lines: &mut [ReplyLine], len: u64) {
    match lines.last_mut() {
        Some(line) => line.skipped = Some(len),
        None => debug!(
            len = len,
            "IMAP literal was skipped without a response line"
        ),
    }
}

/// The answer to a body fetch: the messages that arrived, and the ones the
/// client discarded for being above [`wire::MAX_LITERAL`] (UID and size).
#[derive(Debug, Default)]
pub struct BodyFetch {
    pub fetched: Vec<Fetch>,
    pub too_large: Vec<(u32, u64)>,
}

fn fetches(reply: Reply) -> Vec<Fetch> {
    split_fetches(reply).fetched
}

fn split_fetches(reply: Reply) -> BodyFetch {
    let mut out = BodyFetch::default();
    for line in reply.lines {
        match wire::parse_fetch(&line.line, line.literal.as_deref()) {
            Some(fetch) if line.skipped.is_some() => {
                warn!(
                    uid = fetch.uid,
                    "Skipping a message above the IMAP literal cap"
                );
                let size = fetch.size.max(line.skipped.unwrap_or(0));
                out.too_large.push((fetch.uid, size));
            }
            Some(fetch) => out.fetched.push(fetch),
            None => debug!(
                line = %String::from_utf8_lossy(&line.line),
                "IMAP line was not a FETCH response"
            ),
        }
    }
    out
}

fn protocol(what: &str, reply: &Reply) -> MailbakError {
    MailbakError::Internal(format!(
        "{what}: {} {}",
        reply.status.as_str(),
        reply.text.trim()
    ))
}

/// Whether a sign-in refusal is the server's own temporary trouble rather than
/// a decision about the password.
///
/// Gmail answers `[LIMIT]` or `[UNAVAILABLE]` when it has had too many login
/// attempts or simultaneous connections, and Gmail (with some other providers)
/// describes that same condition as `[AUTHENTICATIONFAILED] Too many
/// simultaneous connections` or `[ALERT] Too many simultaneous connections`.
/// `[SERVERBUG]` is the server admitting a failure of its own. None of those
/// means the password is wrong, so the run must retry rather than park the
/// backup on the sign-in card until someone types the password again.
fn refusal_is_temporary(text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    const MARKERS: &[&str] = &[
        "[limit]",
        "[unavailable]",
        "[serverbug]",
        "too many",
        "connection limit",
        "temporar",
        "try again",
        "rate limit",
        "throttl",
        "overload",
        "busy",
    ];
    MARKERS.iter().any(|marker| text.contains(marker))
}

fn unreachable(host: &str, err: &std::io::Error) -> MailbakError {
    debug!(host = %host, error = %err, "IMAP connection failed");
    MailbakError::CannotReachServer {
        host: host.to_string(),
    }
}

/// The value of a response code such as `[UIDVALIDITY 1700000000]`.
fn response_code(data: &[u8], key: &str) -> Option<u32> {
    let text = String::from_utf8_lossy(data);
    let open = text.find('[')?;
    let close = open + text[open..].find(']')?;
    let mut parts = text[open + 1..close].split_ascii_whitespace();
    let name = parts.next()?;
    if !name.eq_ignore_ascii_case(key) {
        return None;
    }
    parts.next()?.parse().ok()
}

fn validate_header_fields(fields: &[&str]) -> Result<(), MailbakError> {
    for field in fields {
        if field.is_empty()
            || !field
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        {
            return Err(MailbakError::Internal(format!(
                "bad header field name: {field}"
            )));
        }
    }
    Ok(())
}

/// A UID sequence set: sorted, runs of consecutive UIDs written as `start:end`.
pub fn uid_set(uids: &[u32]) -> String {
    let mut sorted = uids.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    let mut out = String::new();
    let mut index = 0;
    while index < sorted.len() {
        let start = sorted[index];
        let mut end = start;
        while index + 1 < sorted.len() && end.checked_add(1) == Some(sorted[index + 1]) {
            index += 1;
            end = sorted[index];
        }
        if !out.is_empty() {
            out.push(',');
        }
        if start == end {
            out.push_str(&start.to_string());
        } else {
            out.push_str(&format!("{start}:{end}"));
        }
        index += 1;
    }
    out
}

/// Quote an IMAP string, escaping the two characters a quoted string reserves.
fn quote(value: &str) -> Result<String, MailbakError> {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' | '\\' => {
                out.push('\\');
                out.push(ch);
            }
            '\r' | '\n' | '\0' => {
                return Err(MailbakError::Internal(
                    "IMAP string contains a control character".to_string(),
                ));
            }
            _ => out.push(ch),
        }
    }
    out.push('"');
    Ok(out)
}

/// Encode a mailbox name in modified UTF-7, the spelling RFC 3501 requires on
/// the wire. Printable ASCII passes through, `&` becomes `&-`, and everything
/// else is one shift sequence of UTF-16BE in base64 with `,` for `/`.
fn encode_modified_utf7(name: &str) -> String {
    let mut out = String::new();
    let mut pending: Vec<u16> = Vec::new();
    for ch in name.chars() {
        if ch == '&' {
            flush_shift(&mut out, &mut pending);
            out.push_str("&-");
        } else if ch.is_ascii() && !ch.is_ascii_control() {
            flush_shift(&mut out, &mut pending);
            out.push(ch);
        } else {
            let mut units = [0u16; 2];
            pending.extend_from_slice(ch.encode_utf16(&mut units));
        }
    }
    flush_shift(&mut out, &mut pending);
    out
}

fn flush_shift(out: &mut String, pending: &mut Vec<u16>) {
    if pending.is_empty() {
        return;
    }
    let bytes: Vec<u8> = pending.iter().flat_map(|unit| unit.to_be_bytes()).collect();
    pending.clear();
    out.push('&');
    out.push_str(&STANDARD_NO_PAD.encode(bytes).replace('/', ","));
    out.push('-');
}

#[cfg(test)]
mod tests {
    use std::net::{SocketAddr, TcpListener};
    use std::thread::{self, JoinHandle};

    use super::*;

    /// A scripted IMAP server on a plain TCP socket. Each test writes the
    /// responses and checks the commands it received.
    struct FakeServer {
        addr: SocketAddr,
        handle: Option<JoinHandle<()>>,
    }

    impl FakeServer {
        fn start(script: impl FnOnce(&mut TcpStream) + Send + 'static) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let handle = thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(10)))
                    .unwrap();
                script(&mut socket);
            });
            Self {
                addr,
                handle: Some(handle),
            }
        }

        fn client(&self) -> Client<TcpStream> {
            let socket = TcpStream::connect(self.addr).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            socket
                .set_write_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            Client::attach("mail.test", socket)
        }
    }

    impl Drop for FakeServer {
        fn drop(&mut self) {
            // The script's own unwrap reports a bug in the test; do not turn it
            // into a second panic here.
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    fn reply(socket: &mut TcpStream, text: &str) {
        socket.write_all(text.as_bytes()).unwrap();
        socket.flush().unwrap();
    }

    fn read_line(socket: &mut TcpStream) -> String {
        let mut line = Vec::new();
        loop {
            let mut byte = [0u8; 1];
            socket.read_exact(&mut byte).unwrap();
            match byte[0] {
                b'\n' => break,
                b'\r' => {}
                other => line.push(other),
            }
        }
        String::from_utf8(line).unwrap()
    }

    fn read_bytes(socket: &mut TcpStream, len: usize) -> Vec<u8> {
        let mut buf = vec![0u8; len];
        socket.read_exact(&mut buf).unwrap();
        buf
    }

    /// Read one command, answering literal markers with a continuation so the
    /// client can send the bytes. The literals are inlined in the answer.
    fn read_command(socket: &mut TcpStream) -> String {
        let mut command = String::new();
        let mut line = read_line(socket);
        loop {
            match trailing_literal(&line) {
                Some((text, len)) => {
                    command.push_str(text);
                    reply(socket, "+ go ahead\r\n");
                    command.push_str(&String::from_utf8_lossy(&read_bytes(socket, len)));
                    line = read_line(socket);
                    if line.is_empty() {
                        return command;
                    }
                }
                None => {
                    command.push_str(&line);
                    return command;
                }
            }
        }
    }

    fn trailing_literal(line: &str) -> Option<(&str, usize)> {
        let open = line.rfind('{')?;
        let len = line[open + 1..].strip_suffix('}')?.parse().ok()?;
        Some((&line[..open], len))
    }

    #[test]
    fn signs_in_lists_fetches_and_says_goodbye() {
        const HEADER_101: &str = "Date: Fri, 27 Nov 2026 10:42:31 +0100\r\n\
                                  From: Maria Chen <maria@chenbuilds.example>\r\n\
                                  Subject: Kitchen quote\r\n\
                                  Message-ID: <quote-1@chenbuilds.example>\r\n\r\n";
        const BODY_101: &str = "Subject: Kitchen quote\r\n\r\nThanks for the call.\r\n";

        let server = FakeServer::start(|socket| {
            reply(socket, "* OK Example IMAP ready\r\n");

            assert_eq!(read_command(socket), "a1 LOGIN alice secret");
            reply(socket, "a1 OK LOGIN completed\r\n");

            assert_eq!(read_command(socket), "a2 CAPABILITY");
            reply(
                socket,
                "* CAPABILITY IMAP4rev1 UIDPLUS MOVE\r\na2 OK CAPABILITY completed\r\n",
            );

            assert_eq!(read_command(socket), "a3 LIST \"\" \"*\"");
            reply(
                socket,
                "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n\
                 * LIST (\\HasChildren \\Noselect) \"/\" \"Archive\"\r\n\
                 * LIST (\\HasNoChildren) \"/\" \"Entw&APw-rfe\"\r\n\
                 a3 OK LIST completed\r\n",
            );

            assert_eq!(read_command(socket), "a4 EXAMINE \"Entw&APw-rfe\"");
            reply(
                socket,
                "* 12 EXISTS\r\n\
                 * OK [UIDVALIDITY 1700000000] UIDs valid\r\n\
                 * OK [UIDNEXT 13] Predicted next UID\r\n\
                 a4 OK [READ-ONLY] EXAMINE completed\r\n",
            );

            assert_eq!(read_command(socket), "a5 UID SEARCH UID 100:*");
            reply(socket, "* SEARCH 101 102 103\r\na5 OK SEARCH completed\r\n");

            assert_eq!(
                read_command(socket),
                "a6 UID FETCH 101:103 (UID FLAGS INTERNALDATE RFC822.SIZE \
                 BODY.PEEK[HEADER.FIELDS (DATE FROM SUBJECT MESSAGE-ID)])"
            );
            reply(
                socket,
                &format!(
                    "* 1 FETCH (UID 101 FLAGS (\\Seen) INTERNALDATE \
                     \"27-Nov-2026 10:42:31 +0100\" RFC822.SIZE 4096 \
                     BODY[HEADER.FIELDS (DATE FROM SUBJECT MESSAGE-ID)] {{{}}}\r\n",
                    HEADER_101.len()
                ),
            );
            reply(socket, HEADER_101);
            // The second message has an empty header block: a zero-length
            // literal, then the line that closes the FETCH.
            reply(
                socket,
                ")\r\n* 2 FETCH (UID 102 FLAGS () INTERNALDATE \
                 \"27-Nov-2026 10:42:31 +0100\" RFC822.SIZE 10 \
                 BODY[HEADER.FIELDS (DATE FROM SUBJECT MESSAGE-ID)] {0}\r\n\
                 )\r\na6 OK FETCH completed\r\n",
            );

            assert_eq!(
                read_command(socket),
                "a7 UID FETCH 101:103 (UID RFC822.SIZE BODY.PEEK[])"
            );
            reply(
                socket,
                &format!(
                    "* 1 FETCH (UID 101 RFC822.SIZE {} BODY[] {{{}}}\r\n",
                    BODY_101.len(),
                    BODY_101.len()
                ),
            );
            reply(socket, BODY_101);
            reply(socket, ")\r\na7 OK FETCH completed\r\n");

            assert_eq!(read_command(socket), "a8 UID FETCH 101:103 (UID FLAGS)");
            reply(
                socket,
                "* 1 FETCH (UID 101 FLAGS (\\Seen \\Flagged))\r\n\
                 * 2 FETCH (UID 102 FLAGS ())\r\n\
                 a8 OK FETCH completed\r\n",
            );

            assert_eq!(read_command(socket), "a9 LOGOUT");
            reply(socket, "* BYE Logging out\r\na9 OK LOGOUT completed\r\n");
        });

        let mut client = server.client();
        client.login("alice", "secret").unwrap();
        assert_eq!(
            client.capability().unwrap(),
            ["IMAP4REV1", "UIDPLUS", "MOVE"]
        );

        let folders = client.list().unwrap();
        assert_eq!(folders.len(), 3);
        assert_eq!(folders[0].name, "INBOX");
        assert_eq!(folders[1].attrs, ["\\HasChildren", "\\Noselect"]);
        assert_eq!(folders[2].name, "Entwürfe");

        assert_eq!(
            client.examine("Entwürfe").unwrap(),
            Mailbox {
                exists: 12,
                uidvalidity: 1_700_000_000,
                uidnext: 13,
            }
        );
        assert_eq!(client.uid_search("UID 100:*").unwrap(), [101, 102, 103]);

        let headers = client
            .uid_fetch_headers(&[101, 102, 103], &["DATE", "FROM", "SUBJECT", "MESSAGE-ID"])
            .unwrap();
        assert_eq!(headers.len(), 2);
        assert_eq!(headers[0].uid, 101);
        assert_eq!(headers[0].flags, 1);
        assert_eq!(headers[0].size, 4096);
        assert_eq!(headers[0].internal_date, Some(1_795_772_551));
        assert_eq!(headers[0].data, HEADER_101.as_bytes());
        assert_eq!(headers[1].uid, 102);
        assert!(headers[1].data.is_empty());

        let bodies = client.uid_fetch_body(&[101, 102, 103]).unwrap();
        assert_eq!(bodies.len(), 1);
        assert_eq!(bodies[0].uid, 101);
        assert_eq!(bodies[0].data, BODY_101.as_bytes());

        let flags = client.uid_fetch_flags(&[101, 102, 103]).unwrap();
        assert_eq!(flags.len(), 2);
        assert_eq!(flags[0].flags, 3);
        assert_eq!(flags[1].flags, 0);

        client.logout();
    }

    #[test]
    fn a_refused_login_is_a_sign_in_refusal() {
        let server = FakeServer::start(|socket| {
            reply(socket, "* OK ready\r\n");
            assert_eq!(read_command(socket), "a1 LOGIN alice wrong");
            reply(
                socket,
                "a1 NO [AUTHENTICATIONFAILED] Invalid credentials\r\n",
            );
        });

        let mut client = server.client();
        assert_eq!(
            client.login("alice", "wrong"),
            Err(MailbakError::SignInRefused)
        );
    }

    #[test]
    fn a_rate_limited_login_is_retried_not_called_a_bad_password() {
        let server = FakeServer::start(|socket| {
            reply(socket, "* OK ready\r\n");
            assert_eq!(read_command(socket), "a1 LOGIN alice secret");
            reply(
                socket,
                "a1 NO [LIMIT] Too many login attempts, please try again later.\r\n",
            );
        });

        let mut client = server.client();
        assert_eq!(
            client.login("alice", "secret"),
            Err(MailbakError::ServerBusy)
        );
    }

    #[test]
    fn gmail_connection_limits_beat_its_auth_failed_code() {
        let server = FakeServer::start(|socket| {
            reply(socket, "* OK ready\r\n");
            assert_eq!(read_command(socket), "a1 LOGIN alice secret");
            reply(
                socket,
                "a1 NO [AUTHENTICATIONFAILED] Too many simultaneous connections. (Failure)\r\n",
            );
        });

        let mut client = server.client();
        assert_eq!(
            client.login("alice", "secret"),
            Err(MailbakError::ServerBusy)
        );
    }

    #[test]
    fn a_temporary_refusal_is_recognised_from_the_server_text() {
        for text in [
            "NO [LIMIT] Too many login attempts, please try again later.",
            "NO [UNAVAILABLE] Temporary authentication failure.",
            "NO [SERVERBUG] Internal server error.",
            "NO [ALERT] Too many simultaneous connections. (Failure)",
            "NO Too many failed logins; server busy.",
        ] {
            assert!(refusal_is_temporary(text), "not temporary: {text}");
        }
    }

    #[test]
    fn a_password_decision_is_not_a_temporary_refusal() {
        for text in [
            "NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)",
            "NO [ALERT] Application-specific password required",
            "NO [ALERT] Please log in via your web browser",
            "NO [AUTHORIZATIONFAILED] The account is not permitted",
            "NO AUTHENTICATE failed",
        ] {
            assert!(!refusal_is_temporary(text), "called temporary: {text}");
        }
    }

    #[test]
    fn a_refused_microsoft_token_is_an_expired_token() {
        let sasl = "user=maria@chenfamily.example\x01auth=Bearer token\x01\x01";

        let server = FakeServer::start(move |socket| {
            reply(socket, "* OK ready\r\n");
            assert_eq!(read_command(socket), "a1 AUTHENTICATE XOAUTH2");
            reply(socket, "+ \r\n");

            let sent = read_line(socket);
            let decoded = STANDARD.decode(sent).unwrap();
            assert_eq!(String::from_utf8(decoded).unwrap(), sasl);

            // The server explains the refusal in a continuation; the client
            // must answer with an empty line, then read the tagged NO.
            reply(socket, "+ eyJzdGF0dXMiOiI0MDEifQ==\r\n");
            assert_eq!(read_line(socket), "");
            reply(socket, "a1 NO AUTHENTICATE failed\r\n");
        });

        let mut client = server.client();
        assert_eq!(
            client.authenticate_xoauth2(sasl),
            Err(MailbakError::TokenExpired)
        );
    }

    #[test]
    fn a_temporary_refusal_of_a_microsoft_token_is_retried() {
        let sasl = "user=maria@chenfamily.example\x01auth=Bearer token\x01\x01";

        let server = FakeServer::start(move |socket| {
            reply(socket, "* OK ready\r\n");
            assert_eq!(read_command(socket), "a1 AUTHENTICATE XOAUTH2");
            reply(socket, "+ \r\n");
            let _ = read_line(socket);
            reply(
                socket,
                "a1 NO [UNAVAILABLE] Temporary authentication failure.\r\n",
            );
        });

        let mut client = server.client();
        assert_eq!(
            client.authenticate_xoauth2(sasl),
            Err(MailbakError::ServerBusy)
        );
    }

    #[test]
    fn an_unreachable_server_is_cannot_reach() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let err = Client::connect(
            "127.0.0.1",
            port,
            &TlsPolicy::WebPki,
            Duration::from_millis(500),
        )
        .unwrap_err();
        assert!(matches!(
            err,
            MailbakError::CannotReachServer { ref host } if host == "127.0.0.1"
        ));
    }

    #[test]
    fn uid_sets_write_runs_and_drop_duplicates() {
        assert_eq!(uid_set(&[]), "");
        assert_eq!(uid_set(&[5]), "5");
        assert_eq!(uid_set(&[7, 1, 2, 3, 9, 10, 11]), "1:3,7,9:11");
        assert_eq!(uid_set(&[4, 4, 5, 7]), "4:5,7");
        assert_eq!(uid_set(&[u32::MAX, u32::MAX - 1]), "4294967294:4294967295");
    }

    #[test]
    fn mailbox_names_round_trip_through_modified_utf7() {
        for name in ["INBOX", "Entwürfe", "日本語", "R&D", "Ann\"s mail", "a/b c"] {
            let encoded = encode_modified_utf7(name);
            assert!(
                encoded.bytes().all(|byte| byte.is_ascii()),
                "{name} encoded to non-ASCII {encoded}"
            );
            assert_eq!(wire::decode_modified_utf7(&encoded), name);
        }
        assert_eq!(encode_modified_utf7("Entwürfe"), "Entw&APw-rfe");
        assert_eq!(encode_modified_utf7("R&D"), "R&-D");
        assert_eq!(quote("R&D").unwrap(), "\"R&D\"");
        assert_eq!(quote("Ann\"s").unwrap(), "\"Ann\\\"s\"");
    }

    #[test]
    fn a_header_field_that_could_break_the_command_is_refused() {
        let server = FakeServer::start(|socket| {
            reply(socket, "* OK ready\r\n");
        });
        let mut client = server.client();
        assert!(matches!(
            client.uid_fetch_headers(&[1], &["DATE) (BODY[]"]),
            Err(MailbakError::Internal(_))
        ));
        assert!(matches!(
            client.uid_search("UID 1:*\r\nLOGOUT"),
            Err(MailbakError::Internal(_))
        ));
    }
}

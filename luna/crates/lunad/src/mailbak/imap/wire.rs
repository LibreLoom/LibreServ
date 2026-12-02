// Owned by task A5.
//! IMAP wire parsing: response lines, `LIST`/`SEARCH`/`FETCH` payloads and literals.
//!
//! Everything here is pure: the client owns the socket and hands bytes in, and gets parsed values
//! or events back. The only allocations are bounded by [`MAX_LINE`] and [`MAX_LITERAL`]: a literal
//! above the cap is counted and thrown away, never held in memory.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use tracing::warn;

/// Longest response line the client accepts, without its CRLF.
pub const MAX_LINE: usize = 64 * 1024;
/// Largest literal the client buffers. A bigger literal is skipped.
pub const MAX_LITERAL: u64 = 64 * 1024 * 1024;

/// The status word that ends a tagged command response.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Ok,
    No,
    Bad,
    PreAuth,
    Bye,
}

impl Status {
    fn parse(token: &[u8]) -> Option<Self> {
        if token.eq_ignore_ascii_case(b"OK") {
            Some(Self::Ok)
        } else if token.eq_ignore_ascii_case(b"NO") {
            Some(Self::No)
        } else if token.eq_ignore_ascii_case(b"BAD") {
            Some(Self::Bad)
        } else if token.eq_ignore_ascii_case(b"PREAUTH") {
            Some(Self::PreAuth)
        } else if token.eq_ignore_ascii_case(b"BYE") {
            Some(Self::Bye)
        } else {
            None
        }
    }

    /// True for `OK`, the status that completes a command successfully.
    pub fn is_ok(self) -> bool {
        matches!(self, Self::Ok)
    }

    /// The wire spelling, for error messages.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "OK",
            Self::No => "NO",
            Self::Bad => "BAD",
            Self::PreAuth => "PREAUTH",
            Self::Bye => "BYE",
        }
    }
}

/// One line from the server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Response {
    /// `* <kind> <data>`, for example `* OK [UIDVALIDITY 17] ready`.
    Untagged { kind: String, data: Vec<u8> },
    /// `* <number> <kind> <data>`, for example `* 12 EXISTS` or `* 1 FETCH (...)`.
    Numbered {
        number: u32,
        kind: String,
        data: Vec<u8>,
    },
    /// `<tag> <status> <text>`, the completion of a command.
    Tagged {
        tag: String,
        status: Status,
        text: String,
    },
    /// `+ <text>`, the server is waiting for literal or continuation data.
    Continuation { text: String },
    /// A line that matches no response shape. The client treats it as a protocol error.
    Unknown { line: Vec<u8> },
}

impl Response {
    /// True when this is a tagged `OK` line.
    pub fn is_ok(&self) -> bool {
        matches!(
            self,
            Self::Tagged {
                status: Status::Ok,
                ..
            }
        )
    }
}

/// Parse one response line, with or without its CRLF.
pub fn parse_line(line: &[u8]) -> Response {
    let line = trim_line_end(line);
    if line.is_empty() {
        return Response::Unknown { line: Vec::new() };
    }
    match line[0] {
        b'*' => {
            let rest = line[1..].strip_prefix(b" ").unwrap_or(&line[1..]);
            match parse_untagged(rest) {
                Response::Unknown { .. } => Response::Unknown {
                    line: line.to_vec(),
                },
                response => response,
            }
        }
        b'+' => {
            let rest = line[1..].strip_prefix(b" ").unwrap_or(&line[1..]);
            Response::Continuation {
                text: text_lossy(rest),
            }
        }
        _ => parse_tagged(line),
    }
}

fn parse_untagged(rest: &[u8]) -> Response {
    let (first, after_first) = split_token(rest);
    if first.is_empty() {
        return Response::Unknown {
            line: rest.to_vec(),
        };
    }
    if let Some(number) = parse_u32(first) {
        let (kind, data) = split_token(after_first);
        if kind.is_empty() {
            return Response::Unknown {
                line: rest.to_vec(),
            };
        }
        return Response::Numbered {
            number,
            kind: text_lossy(kind).to_ascii_uppercase(),
            data: data.to_vec(),
        };
    }
    Response::Untagged {
        kind: text_lossy(first).to_ascii_uppercase(),
        data: after_first.to_vec(),
    }
}

fn parse_tagged(line: &[u8]) -> Response {
    let (tag, rest) = split_token(line);
    let (status, text) = split_token(rest);
    match (tag.is_empty(), Status::parse(status)) {
        (false, Some(status)) => Response::Tagged {
            tag: text_lossy(tag),
            status,
            text: text_lossy(text),
        },
        _ => Response::Unknown {
            line: line.to_vec(),
        },
    }
}

/// One folder from a `LIST` response, with its modified UTF-7 name decoded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Folder {
    pub name: String,
    /// The hierarchy separator, `None` when the server sent `NIL`.
    pub delimiter: Option<char>,
    /// Attributes such as `\HasNoChildren` or `\Sent`, in wire order.
    pub attrs: Vec<String>,
}

/// Parse a `LIST`/`LSUB`/`XLIST` response, either as the full line
/// (`* LIST (\HasNoChildren) "/" "INBOX"`) or as the data after the kind
/// (`(\HasNoChildren) "/" "INBOX"`). Names are decoded from modified UTF-7.
pub fn parse_list(line: &[u8]) -> Option<Folder> {
    let line = trim_line_end(line);
    let mut cursor = Cursor::new(line);
    cursor.skip_spaces();
    if cursor.eat(b'*') {
        cursor.skip_spaces();
        let kind = cursor.take_atom();
        if !kind.eq_ignore_ascii_case(b"LIST")
            && !kind.eq_ignore_ascii_case(b"LSUB")
            && !kind.eq_ignore_ascii_case(b"XLIST")
        {
            return None;
        }
        cursor.skip_spaces();
    }
    let attrs_bytes = cursor.grouped()?;
    let mut attrs = Vec::new();
    let mut inner = Cursor::new(attrs_bytes);
    loop {
        inner.skip_spaces();
        if inner.peek().is_none() {
            break;
        }
        let atom = inner.take_atom();
        if atom.is_empty() {
            return None;
        }
        attrs.push(text_lossy(atom));
    }
    cursor.skip_spaces();
    let is_nil = cursor.starts_with_ignore_ascii_case(b"NIL")
        && cursor.rest().get(3).is_none_or(|&byte| byte == b' ');
    let delimiter = if is_nil {
        cursor.pos += 3;
        None
    } else {
        let raw = cursor.astring()?;
        text_lossy(&raw).chars().next()
    };
    cursor.skip_spaces();
    let raw_name = cursor.astring()?;
    let name = decode_modified_utf7(&text_lossy(&raw_name));
    Some(Folder {
        name,
        delimiter,
        attrs,
    })
}

/// Parse a `SEARCH` response into UIDs. Accepts the full line or just the numbers, and ignores a
/// trailing `(MODSEQ ...)` so a `CONDSTORE` server still works.
pub fn parse_search(line: &[u8]) -> Vec<u32> {
    let line = trim_line_end(line);
    let mut cursor = Cursor::new(line);
    cursor.skip_spaces();
    if cursor.eat(b'*') {
        cursor.skip_spaces();
    }
    let rest = cursor.rest();
    if rest.len() >= 6
        && rest[..6].eq_ignore_ascii_case(b"SEARCH")
        && rest.get(6).is_none_or(|&byte| byte == b' ')
    {
        cursor.pos += 6;
    }
    let mut uids = Vec::new();
    loop {
        cursor.skip_spaces();
        match cursor.peek() {
            None | Some(b'(') => break,
            Some(b'0'..=b'9') => {
                if let Some(number) = cursor.number().and_then(|n| u32::try_from(n).ok()) {
                    uids.push(number);
                }
            }
            Some(_) => cursor.pos += 1,
        }
    }
    uids
}

/// The part of a message a `FETCH` literal came from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Section {
    /// `HEADER` or `HEADER.FIELDS (...)`.
    Header,
    /// `BODY[]`, the whole message.
    Body,
    /// `TEXT`, the body without its headers.
    Text,
    /// A MIME part path such as `1.2`.
    Other(String),
}

impl Section {
    fn from_spec(spec: &str) -> Self {
        let spec = spec.trim();
        let upper = spec.to_ascii_uppercase();
        if upper.is_empty() {
            Self::Body
        } else if upper == "TEXT" {
            Self::Text
        } else if upper == "HEADER" || upper.starts_with("HEADER.") {
            Self::Header
        } else {
            Self::Other(spec.to_string())
        }
    }
}

/// The parts of a `FETCH` response the sync engine reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fetch {
    /// Message sequence number in the mailbox.
    pub seq: u32,
    pub uid: u32,
    /// Flags in the schema's order: bit 1 seen, bit 2 flagged, bit 4 answered.
    pub flags: u32,
    /// INTERNALDATE as unix seconds.
    pub internal_date: Option<i64>,
    /// `RFC822.SIZE` in bytes, 0 when the server did not send it.
    pub size: u64,
    /// Which part of the message the literal came from.
    pub section: Option<Section>,
    /// The literal bytes, empty when the response had no literal.
    pub data: Vec<u8>,
}

/// Parse a `FETCH` response.
///
/// `literal` is the bytes the caller got for the `{n}` marker at the end of the line. They land
/// in [`Fetch::data`], and [`Fetch::section`] says which part of the message they belong to.
pub fn parse_fetch(line: &[u8], literal: Option<&[u8]>) -> Option<Fetch> {
    let line = trim_line_end(line);
    let mut cursor = Cursor::new(line);
    cursor.skip_spaces();
    if cursor.eat(b'*') {
        cursor.skip_spaces();
    }
    let mut seq = 0;
    if let Some(number) = cursor.number() {
        seq = u32::try_from(number).ok()?;
        cursor.skip_spaces();
    }
    if !cursor.take_atom().eq_ignore_ascii_case(b"FETCH") {
        return None;
    }
    cursor.skip_spaces();
    if !cursor.eat(b'(') {
        return None;
    }
    let mut fetch = Fetch {
        seq,
        uid: 0,
        flags: 0,
        internal_date: None,
        size: 0,
        section: None,
        data: literal.map(|bytes| bytes.to_vec()).unwrap_or_default(),
    };
    loop {
        cursor.skip_spaces();
        if cursor.peek().is_none() || cursor.peek() == Some(b')') {
            break;
        }
        if cursor.starts_with_ignore_ascii_case(b"BODY[")
            || cursor.starts_with_ignore_ascii_case(b"BODY.PEEK[")
        {
            let open = cursor.rest().iter().position(|&byte| byte == b'[')?;
            cursor.pos += open + 1;
            let close = cursor.rest().iter().position(|&byte| byte == b']')?;
            fetch.section = Some(Section::from_spec(&text_lossy(&cursor.rest()[..close])));
            cursor.pos += close + 1;
            // A partial fetch carries `<offset>` after the section, before the value.
            if cursor.peek() == Some(b'<') {
                let end = cursor.rest().iter().position(|&byte| byte == b'>')?;
                cursor.pos += end + 1;
            }
            cursor.skip_spaces();
            if is_literal_start(&cursor) {
                literal_marker(cursor.rest())?;
                break;
            }
            // "NIL": the server had no section body to send.
            let _ = cursor.take_atom();
            continue;
        }
        let key = cursor.take_atom();
        if key.is_empty() {
            return None;
        }
        if key.eq_ignore_ascii_case(b"UID") {
            cursor.skip_spaces();
            fetch.uid = u32::try_from(cursor.number()?).ok()?;
        } else if key.eq_ignore_ascii_case(b"FLAGS") {
            cursor.skip_spaces();
            fetch.flags = parse_flags(cursor.grouped()?);
        } else if key.eq_ignore_ascii_case(b"INTERNALDATE") {
            cursor.skip_spaces();
            let raw = cursor.quoted()?;
            fetch.internal_date = parse_internal_date(&text_lossy(&raw));
        } else if key.eq_ignore_ascii_case(b"RFC822.SIZE") {
            cursor.skip_spaces();
            fetch.size = cursor.number()?;
        } else if key.eq_ignore_ascii_case(b"RFC822.HEADER")
            || key.eq_ignore_ascii_case(b"RFC822.TEXT")
        {
            fetch.section = Some(if key.eq_ignore_ascii_case(b"RFC822.HEADER") {
                Section::Header
            } else {
                Section::Text
            });
            cursor.skip_spaces();
            if is_literal_start(&cursor) {
                literal_marker(cursor.rest())?;
                break;
            }
        } else {
            // Unknown item: skip its value without guessing at its meaning.
            cursor.skip_spaces();
            match cursor.peek() {
                None => break,
                Some(b'(') => {
                    cursor.grouped()?;
                }
                Some(b'"') => {
                    cursor.quoted()?;
                }
                _ if is_literal_start(&cursor) => {
                    literal_marker(cursor.rest())?;
                    break;
                }
                Some(_) => {
                    cursor.take_atom();
                }
            }
        }
    }
    Some(fetch)
}

/// Parse the header fetch the sync engine issues:
/// `UID FETCH (...) BODY[HEADER.FIELDS (...)] {n}`.
///
/// The same parser as [`parse_fetch`], named for the call site.
pub fn parse_fetch_header(line: &[u8], literal: Option<&[u8]>) -> Option<Fetch> {
    parse_fetch(line, literal)
}

/// Parse the length announced by a trailing literal marker (`{123}`, `{123+}` or `~{123}`), if the
/// line ends with one.
pub fn literal_marker(line: &[u8]) -> Option<u64> {
    let line = trim_line_end(line);
    let open = line.iter().rposition(|&byte| byte == b'{')?;
    let tail = line[open + 1..].strip_suffix(b"}")?;
    let digits = tail.strip_suffix(b"+").unwrap_or(tail);
    parse_u64(digits)
}

/// Parse an IMAP `INTERNALDATE` (`27-Nov-2026 10:42:31 +0100`) into unix seconds.
pub fn parse_internal_date(value: &str) -> Option<i64> {
    let mut parts = value.split_ascii_whitespace();
    let date = parts.next()?;
    let time = parts.next()?;
    let zone = parts.next()?;

    let mut date_parts = date.split('-');
    let day: i64 = date_parts.next()?.parse().ok()?;
    let month = month_number(date_parts.next()?)?;
    let year: i64 = date_parts.next()?.parse().ok()?;

    let mut time_parts = time.split(':');
    let hour: i64 = time_parts.next()?.parse().ok()?;
    let minute: i64 = time_parts.next()?.parse().ok()?;
    let second: i64 = time_parts.next()?.parse().ok()?;
    if !(1..=31).contains(&day)
        || !(0..24).contains(&hour)
        || !(0..60).contains(&minute)
        || !(0..60).contains(&second)
    {
        return None;
    }

    // A hostile or broken server can put any bytes in the zone. Work on the
    // sign as a byte and check the four digits before slicing, so a multibyte
    // character can never split at a panic point.
    let (sign, digits) = match zone.as_bytes().first() {
        Some(b'-') => (-1, &zone[1..]),
        Some(b'+') => (1, &zone[1..]),
        _ => return None,
    };
    if digits.len() != 4 || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let zone_hours: i64 = digits[..2].parse().ok()?;
    let zone_minutes: i64 = digits[2..].parse().ok()?;
    let offset = (zone_hours * 3600 + zone_minutes * 60) * sign;

    let days = days_from_civil(year, month, day);
    Some(days * 86_400 + hour * 3_600 + minute * 60 + second - offset)
}

fn month_number(name: &str) -> Option<i64> {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    MONTHS
        .iter()
        .position(|month| month.eq_ignore_ascii_case(name))
        .map(|index| index as i64 + 1)
}

/// Days since 1970-01-01 for a proleptic Gregorian date.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month_prime = (month + 9) % 12;
    let day_of_year = (153 * month_prime + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn parse_flags(group: &[u8]) -> u32 {
    const SEEN: u32 = 1;
    const FLAGGED: u32 = 2;
    const ANSWERED: u32 = 4;
    let mut flags = 0;
    let mut cursor = Cursor::new(group);
    loop {
        cursor.skip_spaces();
        if cursor.peek().is_none() {
            break;
        }
        let atom = cursor.take_atom();
        if atom.is_empty() {
            cursor.pos += 1;
            continue;
        }
        if atom.eq_ignore_ascii_case(b"\\Seen") {
            flags |= SEEN;
        } else if atom.eq_ignore_ascii_case(b"\\Flagged") {
            flags |= FLAGGED;
        } else if atom.eq_ignore_ascii_case(b"\\Answered") {
            flags |= ANSWERED;
        }
    }
    flags
}

/// Decode an IMAP modified UTF-7 mailbox name (`Entw&APw-rfe` -> `Entwürfe`).
///
/// A malformed shift sequence is kept as it arrived, so a server that sends a raw UTF-8 name still
/// yields something readable.
pub fn decode_modified_utf7(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut rest = name;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        let Some(dash) = after.find('-') else {
            // No terminator: not a shift sequence.
            out.push('&');
            out.push_str(after);
            return out;
        };
        let encoded = &after[..dash];
        if encoded.is_empty() {
            out.push('&');
        } else if let Some(decoded) = decode_utf16_base64(encoded) {
            out.push_str(&decoded);
        } else {
            out.push('&');
            out.push_str(encoded);
            out.push('-');
        }
        rest = &after[dash + 1..];
    }
    out.push_str(rest);
    out
}

fn decode_utf16_base64(encoded: &str) -> Option<String> {
    if !encoded
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'+' || byte == b',' || byte == b'/')
    {
        return None;
    }
    let mut standard = encoded.replace(',', "/");
    while !standard.len().is_multiple_of(4) {
        standard.push('=');
    }
    let bytes = STANDARD.decode(standard).ok()?;
    if !bytes.len().is_multiple_of(2) {
        return None;
    }
    let units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| u16::from_be_bytes(*pair))
        .collect();
    String::from_utf16(&units).ok()
}

/// One complete piece of a server response, as the literal reader sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireEvent {
    /// A CRLF-terminated line, without the CRLF.
    Line(Vec<u8>),
    /// The bytes of a literal announced by the preceding line.
    Literal(Vec<u8>),
    /// A literal above [`MAX_LITERAL`]: its announced length, with the bytes discarded.
    LiteralSkipped { len: u64 },
}

/// Why the literal reader rejected the bytes it was given.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WireError {
    /// A line ran past [`MAX_LINE`] before its CRLF arrived.
    LineTooLong { limit: usize },
}

impl std::fmt::Display for WireError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::LineTooLong { limit } => {
                write!(formatter, "IMAP response line exceeded {limit} bytes")
            }
        }
    }
}

impl std::error::Error for WireError {}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
enum ReaderState {
    #[default]
    Line,
    Literal {
        left: u64,
        buf: Vec<u8>,
    },
    Skip {
        left: u64,
        announced: u64,
    },
}

/// Splits the byte stream into response lines and literal payloads.
///
/// Feed socket bytes in any chunk sizes; CRLFs split across chunks, and CRLFs inside a literal,
/// are handled. A line above [`MAX_LINE`] is an error. A literal above [`MAX_LITERAL`] is counted
/// and discarded (reported as [`WireEvent::LiteralSkipped`]) without allocating its length.
#[derive(Debug, Default)]
pub struct LiteralReader {
    line: Vec<u8>,
    state: ReaderState,
}

impl LiteralReader {
    pub fn new() -> Self {
        Self::default()
    }

    /// True when no partial line or literal is buffered.
    pub fn is_idle(&self) -> bool {
        matches!(self.state, ReaderState::Line) && self.line.is_empty()
    }

    /// Feed bytes from the server and receive whole line and literal events, in order.
    pub fn feed(&mut self, bytes: &[u8]) -> Result<Vec<WireEvent>, WireError> {
        let mut input = bytes;
        let mut events = Vec::new();
        loop {
            let state = std::mem::take(&mut self.state);
            match state {
                ReaderState::Line => {
                    if let Some(end) = input.iter().position(|&byte| byte == b'\n') {
                        if self.line.len() + end > MAX_LINE + 1 {
                            self.line.clear();
                            return Err(WireError::LineTooLong { limit: MAX_LINE });
                        }
                        self.line.extend_from_slice(&input[..end]);
                        input = &input[end + 1..];
                        let mut line = std::mem::take(&mut self.line);
                        if line.last() == Some(&b'\r') {
                            line.pop();
                        }
                        if line.len() > MAX_LINE {
                            return Err(WireError::LineTooLong { limit: MAX_LINE });
                        }
                        match literal_marker(&line) {
                            Some(len) if len > MAX_LITERAL => {
                                warn!(
                                    announced = len,
                                    limit = MAX_LITERAL,
                                    "Skipping an IMAP literal above the size cap"
                                );
                                self.state = ReaderState::Skip {
                                    left: len,
                                    announced: len,
                                };
                                events.push(WireEvent::Line(line));
                            }
                            Some(0) => {
                                events.push(WireEvent::Line(line));
                                events.push(WireEvent::Literal(Vec::new()));
                                self.state = ReaderState::Line;
                            }
                            Some(len) => {
                                self.state = ReaderState::Literal {
                                    left: len,
                                    buf: Vec::with_capacity(len as usize),
                                };
                                events.push(WireEvent::Line(line));
                            }
                            None => {
                                self.state = ReaderState::Line;
                                events.push(WireEvent::Line(line));
                            }
                        }
                    } else {
                        // One byte of grace when the chunk ends with CR: its LF may be next.
                        let limit = if input.last() == Some(&b'\r') {
                            MAX_LINE + 1
                        } else {
                            MAX_LINE
                        };
                        if self.line.len() + input.len() > limit {
                            self.line.clear();
                            return Err(WireError::LineTooLong { limit: MAX_LINE });
                        }
                        self.line.extend_from_slice(input);
                        self.state = ReaderState::Line;
                        break;
                    }
                }
                ReaderState::Literal { left, mut buf } => {
                    let take = left.min(input.len() as u64) as usize;
                    buf.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    let left = left - take as u64;
                    if left == 0 {
                        events.push(WireEvent::Literal(buf));
                        self.state = ReaderState::Line;
                    } else {
                        self.state = ReaderState::Literal { left, buf };
                    }
                }
                ReaderState::Skip { left, announced } => {
                    let take = left.min(input.len() as u64) as usize;
                    input = &input[take..];
                    let left = left - take as u64;
                    if left == 0 {
                        events.push(WireEvent::LiteralSkipped { len: announced });
                        self.state = ReaderState::Line;
                    } else {
                        self.state = ReaderState::Skip { left, announced };
                    }
                }
            }
            if input.is_empty() {
                break;
            }
        }
        Ok(events)
    }
}

struct Cursor<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn rest(&self) -> &'a [u8] {
        &self.bytes[self.pos..]
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn eat(&mut self, byte: u8) -> bool {
        if self.peek() == Some(byte) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn skip_spaces(&mut self) {
        while self.peek() == Some(b' ') {
            self.pos += 1;
        }
    }

    fn number(&mut self) -> Option<u64> {
        let start = self.pos;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.pos += 1;
        }
        if start == self.pos {
            return None;
        }
        parse_u64(&self.bytes[start..self.pos])
    }

    fn take_atom(&mut self) -> &'a [u8] {
        let start = self.pos;
        while let Some(byte) = self.peek() {
            if matches!(byte, b' ' | b'(' | b')' | b'[' | b']' | b'{' | b'"' | b'~') {
                break;
            }
            self.pos += 1;
        }
        &self.bytes[start..self.pos]
    }

    fn starts_with_ignore_ascii_case(&self, prefix: &[u8]) -> bool {
        let rest = self.rest();
        rest.len() >= prefix.len() && rest[..prefix.len()].eq_ignore_ascii_case(prefix)
    }

    fn quoted(&mut self) -> Option<Vec<u8>> {
        if !self.eat(b'"') {
            return None;
        }
        let mut out = Vec::new();
        while let Some(byte) = self.peek() {
            self.pos += 1;
            match byte {
                b'"' => return Some(out),
                b'\\' => {
                    let escaped = self.peek()?;
                    self.pos += 1;
                    out.push(escaped);
                }
                _ => out.push(byte),
            }
        }
        None
    }

    /// Consume a balanced parenthesised group and return its contents.
    fn grouped(&mut self) -> Option<&'a [u8]> {
        if !self.eat(b'(') {
            return None;
        }
        let start = self.pos;
        let mut depth = 1usize;
        while let Some(byte) = self.peek() {
            self.pos += 1;
            match byte {
                b'(' => depth += 1,
                b')' => {
                    depth -= 1;
                    if depth == 0 {
                        return Some(&self.bytes[start..self.pos - 1]);
                    }
                }
                b'"' => {
                    self.pos -= 1;
                    self.quoted()?;
                }
                _ => {}
            }
        }
        None
    }

    fn astring(&mut self) -> Option<Vec<u8>> {
        self.skip_spaces();
        match self.peek()? {
            b'"' => self.quoted(),
            b'{' => None,
            _ => {
                let atom = self.take_atom();
                if atom.is_empty() {
                    None
                } else {
                    Some(atom.to_vec())
                }
            }
        }
    }
}

fn is_literal_start(cursor: &Cursor<'_>) -> bool {
    match cursor.peek() {
        Some(b'{') => true,
        Some(b'~') => cursor.rest().get(1) == Some(&b'{'),
        _ => false,
    }
}

fn split_token(bytes: &[u8]) -> (&[u8], &[u8]) {
    match bytes.iter().position(|&byte| byte == b' ') {
        Some(position) => (&bytes[..position], &bytes[position + 1..]),
        None => (bytes, &[]),
    }
}

fn trim_line_end(line: &[u8]) -> &[u8] {
    let line = line.strip_suffix(b"\n").unwrap_or(line);
    line.strip_suffix(b"\r").unwrap_or(line)
}

fn parse_u32(bytes: &[u8]) -> Option<u32> {
    u32::try_from(parse_u64(bytes)?).ok()
}

fn parse_u64(bytes: &[u8]) -> Option<u64> {
    if bytes.is_empty() {
        return None;
    }
    let mut value: u64 = 0;
    for &byte in bytes {
        if !byte.is_ascii_digit() {
            return None;
        }
        value = value.checked_mul(10)?.checked_add(u64::from(byte - b'0'))?;
    }
    Some(value)
}

fn text_lossy(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_every_response_shape() {
        assert_eq!(
            parse_line(b"* OK [UIDVALIDITY 1700000000] UIDs valid\r\n"),
            Response::Untagged {
                kind: "OK".to_string(),
                data: b"[UIDVALIDITY 1700000000] UIDs valid".to_vec()
            }
        );
        assert_eq!(
            parse_line(b"* 12 EXISTS"),
            Response::Numbered {
                number: 12,
                kind: "EXISTS".to_string(),
                data: Vec::new()
            }
        );
        assert_eq!(
            parse_line(b"* 1 FETCH (UID 42 FLAGS (\\Seen))"),
            Response::Numbered {
                number: 1,
                kind: "FETCH".to_string(),
                data: b"(UID 42 FLAGS (\\Seen))".to_vec()
            }
        );
        assert_eq!(
            parse_line(b"a3 NO [AUTHENTICATIONFAILED] Invalid credentials\r\n"),
            Response::Tagged {
                tag: "a3".to_string(),
                status: Status::No,
                text: "[AUTHENTICATIONFAILED] Invalid credentials".to_string()
            }
        );
        assert_eq!(
            parse_line(b"+ Ready for literal data"),
            Response::Continuation {
                text: "Ready for literal data".to_string()
            }
        );
        assert_eq!(
            parse_line(b"* BYE Logging out"),
            Response::Untagged {
                kind: "BYE".to_string(),
                data: b"Logging out".to_vec()
            }
        );
        assert_eq!(
            parse_line(b"garbage"),
            Response::Unknown {
                line: b"garbage".to_vec()
            }
        );
        assert_eq!(
            parse_line(b"*"),
            Response::Unknown {
                line: b"*".to_vec()
            }
        );
        assert_eq!(parse_line(b""), Response::Unknown { line: Vec::new() });
        assert!(parse_line(b"a1 OK done").is_ok());
    }

    #[test]
    fn parses_list_with_modified_utf7_names() {
        assert_eq!(
            parse_list(b"* LIST (\\HasNoChildren) \"/\" \"Entw&APw-rfe\"\r\n"),
            Some(Folder {
                name: "Entwürfe".to_string(),
                delimiter: Some('/'),
                attrs: vec!["\\HasNoChildren".to_string()]
            })
        );
        assert_eq!(
            parse_list(b"* LIST (\\HasNoChildren \\Sent) \"/\" \"&ZeVnLIqe-\""),
            Some(Folder {
                name: "日本語".to_string(),
                delimiter: Some('/'),
                attrs: vec!["\\HasNoChildren".to_string(), "\\Sent".to_string()]
            })
        );
        assert_eq!(
            parse_list(b"* LIST (\\Noselect) NIL \"Public Folders\""),
            Some(Folder {
                name: "Public Folders".to_string(),
                delimiter: None,
                attrs: vec!["\\Noselect".to_string()]
            })
        );
        // The data form, as returned by Response::Untagged.
        assert_eq!(
            parse_list(b"(\\HasNoChildren) \"/\" \"INBOX\""),
            Some(Folder {
                name: "INBOX".to_string(),
                delimiter: Some('/'),
                attrs: vec!["\\HasNoChildren".to_string()]
            })
        );
        // An escaped quote inside a quoted name.
        assert_eq!(
            parse_list(b"* LIST (\\HasNoChildren) \"/\" \"Ann\\\"s mail\""),
            Some(Folder {
                name: "Ann\"s mail".to_string(),
                delimiter: Some('/'),
                attrs: vec!["\\HasNoChildren".to_string()]
            })
        );
        assert_eq!(parse_list(b"* OK ready"), None);
    }

    #[test]
    fn parses_search_uids() {
        assert_eq!(
            parse_search(b"* SEARCH 101 102 103\r\n"),
            vec![101, 102, 103]
        );
        assert_eq!(parse_search(b"* SEARCH"), Vec::<u32>::new());
        assert_eq!(parse_search(b"* SEARCH 4 8 (MODSEQ 1234)"), vec![4, 8]);
        assert_eq!(parse_search(b"9 10 11"), vec![9, 10, 11]);
        assert_eq!(
            parse_search(b"* SEARCH 1 2 4294967295 4294967296"),
            vec![1, 2, u32::MAX]
        );
    }

    #[test]
    fn parses_fetch_headers() {
        let header = "Date: Fri, 27 Nov 2026 10:42:31 +0100\r\n\
                      From: Maria Chen <maria@chenbuilds.example>\r\n\
                      To: Me <me@example.com>\r\n\
                      Subject: Kitchen quote and timeline\r\n\
                      Message-ID: <quote-1@chenbuilds.example>\r\n\
                      X-Note: * OK not a response\r\n\
                      \r\n";
        let line = format!(
            "* 1 FETCH (UID 48213 FLAGS (\\Seen \\Flagged) INTERNALDATE \
             \"27-Nov-2026 10:42:31 +0100\" RFC822.SIZE 217088 \
             BODY[HEADER.FIELDS (DATE FROM TO CC SUBJECT MESSAGE-ID REFERENCES IN-REPLY-TO \
             LIST-ID LIST-UNSUBSCRIBE)] {{{}}}",
            header.len()
        );
        let fetch = parse_fetch_header(line.as_bytes(), Some(header.as_bytes())).unwrap();
        assert_eq!(fetch.seq, 1);
        assert_eq!(fetch.uid, 48213);
        assert_eq!(fetch.flags, 3);
        assert_eq!(fetch.internal_date, Some(1_795_772_551));
        assert_eq!(fetch.size, 217_088);
        assert_eq!(fetch.section, Some(Section::Header));
        assert_eq!(fetch.data, header.as_bytes().to_vec());
    }

    #[test]
    fn parses_fetch_bodies_and_skips_unknown_items() {
        let fetch = parse_fetch(b"* 7 FETCH (UID 99 BODY[] {5}", Some(b"hello")).unwrap();
        assert_eq!(fetch.section, Some(Section::Body));
        assert_eq!(fetch.data, b"hello".to_vec());

        let fetch = parse_fetch(
            b"* 3 FETCH (UID 7 FLAGS (\\Flagged \\Answered \\Recent))",
            None,
        )
        .unwrap();
        assert_eq!(fetch.uid, 7);
        assert_eq!(fetch.flags, 6);
        assert_eq!(fetch.section, None);
        assert!(fetch.data.is_empty());

        let envelope = b"* 4 FETCH (ENVELOPE (\"Fri, 27 Nov 2026 10:42:31 +0100\" \"Re: hello\" \
                         ((\"Maria\" NIL \"maria\" \"example.com\")) NIL NIL NIL NIL NIL NIL) \
                         UID 8 FLAGS (\\Seen))";
        let fetch = parse_fetch(envelope, None).unwrap();
        assert_eq!(fetch.uid, 8);
        assert_eq!(fetch.flags, 1);

        let partial = parse_fetch(b"* 5 FETCH (UID 10 BODY[1.2]<0> {4}", Some(b"data")).unwrap();
        assert_eq!(partial.section, Some(Section::Other("1.2".to_string())));
        assert_eq!(partial.data, b"data".to_vec());
    }

    #[test]
    fn reads_internal_dates() {
        assert_eq!(
            parse_internal_date("27-Nov-2026 10:42:31 +0100"),
            Some(1_795_772_551)
        );
        assert_eq!(parse_internal_date(" 1-Jan-1970 00:00:00 +0000"), Some(0));
        assert_eq!(
            parse_internal_date("29-Feb-2024 12:00:00 -0500"),
            Some(1_709_226_000)
        );
        assert_eq!(parse_internal_date("27-Xxx-2026 10:42:31 +0100"), None);
        assert_eq!(parse_internal_date("27-Nov-2026 25:42:31 +0100"), None);
        assert_eq!(parse_internal_date("27-Nov-2026 10:42:31"), None);
        // A zone the server made up must not panic at a UTF-8 boundary.
        assert_eq!(parse_internal_date("27-Nov-2026 10:42:31 é123"), None);
        assert_eq!(parse_internal_date("27-Nov-2026 10:42:31 +1é2"), None);
        assert_eq!(parse_internal_date("27-Nov-2026 10:42:31 +01é0"), None);
        assert_eq!(parse_internal_date("27-Nov-2026 10:42:31 0100"), None);
    }

    #[test]
    fn reads_literal_markers() {
        assert_eq!(literal_marker(b"* 1 FETCH (BODY[] {123}"), Some(123));
        assert_eq!(literal_marker(b"* 1 FETCH (BODY[] {123+}"), Some(123));
        assert_eq!(literal_marker(b"* 1 FETCH (BODY[] ~{7}"), Some(7));
        assert_eq!(literal_marker(b"* 1 FETCH (BODY[] {0}"), Some(0));
        assert_eq!(literal_marker(b"* 1 FETCH (BODY[] {x}"), None);
        assert_eq!(literal_marker(b"* 1 FETCH (BODY[] {}"), None);
        assert_eq!(literal_marker(b"* OK ready"), None);
    }

    #[test]
    fn decodes_modified_utf7() {
        assert_eq!(decode_modified_utf7("Entw&APw-rfe"), "Entwürfe");
        assert_eq!(decode_modified_utf7("&ZeVnLIqe-"), "日本語");
        assert_eq!(decode_modified_utf7("R&-D"), "R&D");
        assert_eq!(decode_modified_utf7("A&B & C"), "A&B & C");
        assert_eq!(decode_modified_utf7("plain"), "plain");
        assert_eq!(decode_modified_utf7("&!!!-"), "&!!!-");
        assert_eq!(decode_modified_utf7("&APw"), "&APw");
    }

    #[test]
    fn literal_reader_keeps_crlf_inside_a_literal() {
        let header = "From: a@example.com\r\nX-Note: * OK not a response\r\n\r\n";
        let first_line = format!(
            "* 1 FETCH (UID 5 BODY[HEADER.FIELDS (FROM X-NOTE)] {{{}}}",
            header.len()
        );
        let mut wire = first_line.clone().into_bytes();
        wire.extend_from_slice(b"\r\n");
        wire.extend_from_slice(header.as_bytes());
        wire.extend_from_slice(b")\r\n");
        wire.extend_from_slice(b"a1 OK FETCH completed\r\n");

        let mut reader = LiteralReader::new();
        let mut events = Vec::new();
        // Seven-byte chunks split CRLFs and the literal at awkward places.
        for chunk in wire.chunks(7) {
            events.extend(reader.feed(chunk).unwrap());
        }
        assert_eq!(
            events,
            vec![
                WireEvent::Line(first_line.into_bytes()),
                WireEvent::Literal(header.as_bytes().to_vec()),
                WireEvent::Line(b")".to_vec()),
                WireEvent::Line(b"a1 OK FETCH completed".to_vec()),
            ]
        );
        assert!(reader.is_idle());
    }

    #[test]
    fn literal_reader_handles_zero_and_oversized_literals() {
        let mut reader = LiteralReader::new();
        assert_eq!(
            reader.feed(b"* 1 FETCH (BODY[] {0}\r\n)\r\n").unwrap(),
            vec![
                WireEvent::Line(b"* 1 FETCH (BODY[] {0}".to_vec()),
                WireEvent::Literal(Vec::new()),
                WireEvent::Line(b")".to_vec()),
            ]
        );

        let announced = MAX_LITERAL + 1;
        let head = format!("* 1 FETCH (BODY[] {{{announced}}}");
        let mut wire = head.clone().into_bytes();
        wire.extend_from_slice(b"\r\n");
        let mut fed = reader.feed(&wire).unwrap();
        assert_eq!(fed, vec![WireEvent::Line(head.into_bytes())]);

        let chunk = vec![b'x'; 1024 * 1024];
        let mut left = announced;
        while left > 0 {
            let take = left.min(chunk.len() as u64) as usize;
            fed = reader.feed(&chunk[..take]).unwrap();
            assert!(fed.is_empty() || fed == vec![WireEvent::LiteralSkipped { len: announced }]);
            left -= take as u64;
        }
        assert_eq!(fed, vec![WireEvent::LiteralSkipped { len: announced }]);
        assert_eq!(
            reader.feed(b")\r\n").unwrap(),
            vec![WireEvent::Line(b")".to_vec())]
        );
        assert!(reader.is_idle());
    }

    #[test]
    fn literal_reader_rejects_a_line_above_the_cap() {
        let mut reader = LiteralReader::new();
        let mut wire = vec![b'a'; MAX_LINE];
        wire.extend_from_slice(b"\r\n");
        assert_eq!(
            reader.feed(&wire).unwrap(),
            vec![WireEvent::Line(vec![b'a'; MAX_LINE])]
        );

        let too_long = vec![b'b'; MAX_LINE + 1];
        assert_eq!(
            reader.feed(&too_long),
            Err(WireError::LineTooLong { limit: MAX_LINE })
        );
        assert!(reader.is_idle());
    }

    #[test]
    fn literal_reader_rejects_a_line_split_over_the_cap() {
        let mut reader = LiteralReader::new();
        let line = vec![b'c'; MAX_LINE];
        assert!(reader.feed(&line).unwrap().is_empty());
        assert_eq!(
            reader.feed(b"d"),
            Err(WireError::LineTooLong { limit: MAX_LINE })
        );
        assert!(reader.is_idle());
    }
}

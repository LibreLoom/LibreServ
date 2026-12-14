// Owned by task B2.
//! MIME parsing for the email backup.
//!
//! One raw message goes in; the columns the store keeps, the plain text body,
//! a sanitized HTML body, the attachment index, calendar events and a thread
//! key come out. The raw message itself is kept compressed with zstd level 3
//! (see [`compress`] and [`export_eml`]), so parsing is repeatable: a reader
//! that needs an attachment's bytes parses the stored message again.
//!
//! Bodies are decoded by `mail-parser`. Everything after that is ours and has
//! to be safe for the reader:
//!
//! - [`sanitize_html`] removes scripts, forms and remote styles, and parks
//!   every remote image address in `data-remote-src`, so the message frame may
//!   render the HTML in a sandboxed iframe and load a web image only when the
//!   reader asks for it.
//! - [`clean_text`] strips quoted reply history and the signature, for the
//!   160-character snippet and the content index.
//! - [`extract_ics`] reads the `text/calendar` parts into the event table.

use std::borrow::Cow;
use std::collections::HashMap;

use base64::Engine;

use mail_parser::{
    AddressList, Headers, Message as MimeMessage, MessageParser, MessagePart, PartKind, TextList,
};

/// zstd level used for stored messages. Level 3 is the workspace default:
/// cheap enough for a small box, and mail compresses far better than the
/// ratio hints suggest.
const COMPRESSION_LEVEL: i32 = 3;

/// The number of characters kept as a message's snippet
/// (`messages.snippet`).
const SNIPPET_CHARS: usize = 160;

/// A person on a message: the display name and the address.
///
/// Field names match the `to_json` / `cc_json` shape in the file schema, so
/// the store can serialize the list directly.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Contact {
    pub name: String,
    pub addr: String,
}

/// The headers the store keeps as message columns, already decoded.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedHeaders {
    /// The `Message-ID` without angle brackets.
    pub message_id: String,
    pub subject: String,
    pub from_name: String,
    pub from_addr: String,
    pub to: Vec<Contact>,
    pub cc: Vec<Contact>,
    /// Unix seconds from the `Date` header, or 0 when the header is missing.
    /// The sync falls back to `INTERNALDATE` in that case.
    pub date: i64,
    /// The `List-ID` identifier (the part in angle brackets), not its
    /// human-readable description.
    pub list_id: String,
    /// The first `http(s)` URL in `List-Unsubscribe`, or empty. A `mailto:`
    /// link is never kept.
    pub list_unsubscribe: String,
    /// The message ids named by `In-Reply-To`.
    pub in_reply_to: Vec<String>,
    /// The message ids named by `References`, oldest first.
    pub references: Vec<String>,
}

/// One attachment part, indexed in the `attachments` table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentMeta {
    /// The MIME part path, such as `1.2`, matching the IMAP `BODY` section
    /// numbering.
    pub part_path: String,
    /// The decoded file name, or a sensible fallback.
    pub name: String,
    /// Lowercase `type/subtype`.
    pub mime: String,
    /// Decoded size in bytes.
    pub size: i64,
    /// Blake3 of the decoded bytes, hex.
    pub blake3: String,
    /// The part is meant to be shown in the message body, not listed as a
    /// file.
    pub inline: bool,
}

/// One event from a `text/calendar` part (`events` table).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Event {
    pub title: String,
    /// Unix seconds.
    pub starts: i64,
    /// Unix seconds, when the invite has an end.
    pub ends: Option<i64>,
    pub all_day: bool,
    pub location: String,
}

/// Everything the store and the API need from one raw message.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedMessage {
    pub headers: ParsedHeaders,
    /// The plain text body. HTML-only mail is converted to text here.
    pub text: String,
    /// The HTML body, already passed through [`sanitize_html`]. `None` when
    /// the message has no HTML part.
    pub html: Option<String>,
    pub attachments: Vec<AttachmentMeta>,
    pub events: Vec<Event>,
    /// An opaque short key that groups replies with their root. A reply takes
    /// the root named by `References` (or `In-Reply-To`); a message without
    /// either is its own root by `Message-ID`, so its replies meet it. Only a
    /// message with no ids at all falls back to its normalized subject and
    /// participants.
    pub thread_key: String,
}

/// Parse one raw RFC 5322 message (the bytes IMAP returned for `BODY[]`).
///
/// A message whose structure cannot be read still produces a usable result:
/// `mail-parser` is lenient, and unreadable input yields the default (empty)
/// value rather than an error.
pub fn parse(raw: &[u8]) -> ParsedMessage {
    let Some(message) = MessageParser::new().parse(raw) else {
        return ParsedMessage::default();
    };
    let headers = headers_of(&message);
    let text = text_of(&message);
    let inline = inline_images(&message);
    let html = html_of(&message).map(|html| sanitize_html_with_images(&html, &inline));
    let attachments = attachments_of(&message);
    let events = events_of(&message);
    let thread_key = thread_key(&headers);
    ParsedMessage {
        headers,
        text,
        html,
        attachments,
        events,
        thread_key,
    }
}

/// The clean body text: quoted reply history and the signature are cut off,
/// and runs of blank lines are reduced to one.
///
/// This is what the snippet and the content index use. The reading pane keeps
/// the full [`ParsedMessage::text`].
pub fn clean_text(parsed: &ParsedMessage) -> String {
    let mut out = String::new();
    let mut blank_lines = 0usize;
    for line in parsed.text.lines() {
        let line = line.trim_end();
        if is_reply_marker(line) {
            break;
        }
        if line.trim().is_empty() {
            blank_lines += 1;
            if blank_lines > 1 || out.is_empty() {
                continue;
            }
            out.push('\n');
            continue;
        }
        blank_lines = 0;
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(line);
    }
    out.trim().to_string()
}

/// The first [`SNIPPET_CHARS`] characters of [`clean_text`], for
/// `messages.snippet`.
pub fn snippet(parsed: &ParsedMessage) -> String {
    clean_text(parsed).chars().take(SNIPPET_CHARS).collect()
}

/// Compress a raw message for `messages.raw_zstd` at zstd level 3.
///
/// Compression only fails when memory runs out; the raw bytes are then returned
/// unchanged, and [`export_eml`] returns them as they are.
pub fn compress(raw: &[u8]) -> Vec<u8> {
    zstd::bulk::compress(raw, COMPRESSION_LEVEL).unwrap_or_else(|_| raw.to_vec())
}

/// Decompress a stored message back to its original `.eml` bytes.
///
/// A blob that is not zstd (a blob written when compression failed) is
/// returned unchanged, which is already the original message. The output is
/// capped at the same 64 MiB the IMAP literal reader accepts, so a crafted
/// file cannot make Luna expand a small frame into an unbounded allocation;
/// a frame that would pass the cap yields no message bytes instead.
pub fn export_eml(raw_zstd: &[u8]) -> Vec<u8> {
    if !raw_zstd.starts_with(&ZSTD_MAGIC) {
        return raw_zstd.to_vec();
    }
    match zstd::stream::Decoder::new(raw_zstd) {
        Ok(decoder) => decode_capped(decoder, MAX_EML_BYTES).unwrap_or_default(),
        Err(_) => raw_zstd.to_vec(),
    }
}

/// Read a compressed stream, refusing to keep more than `cap` bytes.
fn decode_capped(mut reader: impl std::io::Read, cap: u64) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut limited = std::io::Read::take(&mut reader, cap + 1);
    std::io::Read::read_to_end(&mut limited, &mut out).ok()?;
    (out.len() as u64 <= cap).then_some(out)
}

/// The first four bytes of every zstd frame; a blob without them is plain.
const ZSTD_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];

/// The most a stored message may expand to: one IMAP literal.
const MAX_EML_BYTES: u64 = 64 * 1024 * 1024;

/// The decoded bytes of one attachment, found by the
/// [`AttachmentMeta::part_path`] stored in the index.
///
/// Attachment bytes live inside the raw message, not in the file's tables;
/// the attachment route parses the stored message again and picks the part by
/// its path.
pub fn attachment_bytes(raw: &[u8], part_path_lookup: &str) -> Option<Vec<u8>> {
    let message = MessageParser::new().parse(raw)?;
    message
        .parts()
        .find(|part| !part.is_multipart() && part_path(*part) == part_path_lookup)
        .map(|part| part_bytes(part).into_owned())
}

/// The bytes of a part. An attached `message/rfc822` keeps its nested
/// message, whose own bytes are the attachment; every other part is
/// transfer-decoded.
fn part_bytes(part: MessagePart<'_>) -> Cow<'_, [u8]> {
    match part.kind() {
        PartKind::Message(nested) => Cow::Borrowed(nested.raw()),
        _ => part.decoded(),
    }
}

/// The attribute a web image's address is parked in until the reader asks for
/// it. Nothing in the sandboxed frame reads it on its own; the web UI's
/// `MessageBody` is the only reader, and it reads this exact name.
const REMOTE_IMAGE_ATTR: &str = "data-remote-src";

/// Make an HTML body safe to render in a sandboxed frame.
///
/// Removed: comments, script elements, `@import` and remote `url(...)` values
/// inside style blocks, forms and their controls, frames and objects, remote
/// stylesheets, `javascript:` and `vbscript:` URLs, and every `on*` event
/// handler attribute. A remote image (`img src`) keeps its tag but loses its
/// address to `data-remote-src`: the frame is forbidden from loading it, and
/// the reader may switch the address back on for this message. Every other
/// remote source (video, audio, backgrounds) is dropped as an attribute.
///
/// `cid:` and relative images stay; [`parse`] replaces a `cid:` source whose
/// part it found with an inline `data:` URI, so the frame never asks the
/// network for a message's own image.
pub fn sanitize_html(html: &str) -> String {
    sanitize_html_with_images(html, &HashMap::new())
}

/// [`sanitize_html`] plus the message's own inline images, keyed by
/// Content-ID. A `cid:` source with a match becomes a `data:` URI, so an
/// inline logo renders without a network request; an unmatched one stays as
/// it was and simply shows nothing.
fn sanitize_html_with_images(html: &str, images: &HashMap<String, String>) -> String {
    let bytes = html.as_bytes();
    let mut budget = ScanBudget::new(bytes.len());
    let mut out = String::with_capacity(html.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            let start = i;
            while i < bytes.len() && bytes[i] != b'<' {
                i += 1;
            }
            out.push_str(&html[start..i]);
            continue;
        }

        if html[i..].starts_with("<!--") {
            i = match html[i + 4..].find("-->") {
                Some(offset) => i + 4 + offset + 3,
                None => bytes.len(),
            };
            continue;
        }

        // Doctype and processing instructions carry nothing to render.
        if matches!(bytes.get(i + 1), Some(&b'!') | Some(&b'?')) {
            i = match tag_end(bytes, i + 1, &mut budget) {
                Some(end) => end + 1,
                None => bytes.len(),
            };
            continue;
        }

        let Some(name) = tag_name(html, i) else {
            // A lone "<" in ordinary text (`2 < 3`).
            out.push('<');
            i += 1;
            continue;
        };
        let Some(end) = tag_end(bytes, i + 1, &mut budget) else {
            out.push_str("&lt;");
            i += 1;
            continue;
        };
        let tag = &html[i..=end];
        let closing = bytes.get(i + 1) == Some(&b'/');
        let name = name.to_ascii_lowercase();
        let next = end + 1;
        match name.as_str() {
            "script" => {
                i = if closing {
                    next
                } else {
                    element_bounds(html, next, "script", &mut budget).1
                };
            }
            "style" => {
                if closing {
                    i = next;
                } else {
                    let (content_end, after) = element_bounds(html, next, "style", &mut budget);
                    out.push_str("<style>");
                    out.push_str(&scrub_css(&html[next..content_end]));
                    out.push_str("</style>");
                    i = after;
                }
            }
            "form" | "input" | "button" | "select" | "textarea" | "optgroup" | "option"
            | "link" | "base" | "meta" | "iframe" | "frameset" | "frame" | "object" | "embed"
            | "applet" | "noscript" => {
                i = next;
            }
            _ => {
                out.push_str(&scrub_tag(tag, images));
                i = next;
            }
        }
    }
    out
}

/// Read every `VEVENT` in an iCalendar (`text/calendar`) block.
///
/// Times with a `Z` are UTC. A local time (`DTSTART;TZID=...`) is treated as
/// UTC too: the file format stores unix seconds and Luna does not carry a
/// timezone database, so the invite's wall-clock time is kept as written.
/// Recurring events contribute their first instance.
pub fn extract_ics(bytes: &[u8]) -> Vec<Event> {
    let text = String::from_utf8_lossy(bytes);
    let lines = unfold_lines(&text);
    let mut events = Vec::new();
    let mut draft: Option<EventDraft> = None;
    let mut cancelled = false;
    let mut in_alarm = false;

    for line in lines {
        let Some((head, value)) = split_property(&line) else {
            continue;
        };
        let mut pieces = head.split(';');
        let name = pieces
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_uppercase();
        let params: Vec<String> = pieces
            .map(|piece| piece.trim().to_ascii_uppercase())
            .collect();
        match name.as_str() {
            "BEGIN" if value.trim().eq_ignore_ascii_case("VEVENT") => {
                draft = Some(EventDraft::default());
                cancelled = false;
                in_alarm = false;
            }
            "END" if value.trim().eq_ignore_ascii_case("VEVENT") => {
                if let Some(draft) = draft.take()
                    && !cancelled
                    && let Some(event) = draft.build()
                {
                    events.push(event);
                }
                cancelled = false;
            }
            "BEGIN" if value.trim().eq_ignore_ascii_case("VALARM") => in_alarm = true,
            "END" if value.trim().eq_ignore_ascii_case("VALARM") => in_alarm = false,
            "STATUS" if !in_alarm && value.trim().eq_ignore_ascii_case("CANCELLED") => {
                cancelled = true;
            }
            "SUMMARY" if !in_alarm => {
                if let Some(draft) = draft.as_mut() {
                    draft.title = unescape_ics(value);
                }
            }
            "LOCATION" if !in_alarm => {
                if let Some(draft) = draft.as_mut() {
                    draft.location = unescape_ics(value);
                }
            }
            "DTSTART" if !in_alarm => {
                if let Some(draft) = draft.as_mut()
                    && let Some((starts, all_day)) = parse_ics_datetime(value, &params)
                {
                    draft.starts = Some(starts);
                    draft.all_day = all_day;
                }
            }
            "DTEND" if !in_alarm => {
                if let Some(draft) = draft.as_mut()
                    && let Some((ends, _)) = parse_ics_datetime(value, &params)
                {
                    draft.ends = Some(ends);
                }
            }
            _ => {}
        }
    }
    events
}

/// The message columns, decoded once.
fn headers_of(message: &MimeMessage<'_>) -> ParsedHeaders {
    let headers = message.headers();
    let (from_name, from_addr) = match headers.from().and_then(|list| list.first()) {
        Some(mailbox) => (
            mailbox.name().unwrap_or_default().trim().to_string(),
            mailbox.address().unwrap_or_default().trim().to_string(),
        ),
        None => (String::new(), String::new()),
    };
    ParsedHeaders {
        message_id: headers.message_id().unwrap_or_default().to_string(),
        subject: headers.subject().unwrap_or_default().to_string(),
        from_name,
        from_addr,
        to: contacts(headers.to()),
        cc: contacts(headers.cc()),
        date: headers
            .date()
            .map(|date| date.to_timestamp())
            .unwrap_or_default(),
        list_id: list_id(headers),
        list_unsubscribe: unsubscribe_url(headers),
        in_reply_to: text_ids(headers.in_reply_to()),
        references: text_ids(headers.references()),
    }
}

fn contacts(list: Option<AddressList<'_>>) -> Vec<Contact> {
    list.map(|list| {
        list.mailboxes()
            .filter_map(|mailbox| {
                let addr = mailbox.address().unwrap_or_default().trim();
                if addr.is_empty() {
                    return None;
                }
                Some(Contact {
                    name: mailbox.name().unwrap_or_default().trim().to_string(),
                    addr: addr.to_string(),
                })
            })
            .collect()
    })
    .unwrap_or_default()
}

fn list_id(headers: Headers<'_>) -> String {
    headers
        .list_id()
        .and_then(|list| {
            let mailbox = list.mailboxes().next()?;
            Some(
                mailbox
                    .address()
                    .or_else(|| mailbox.name())
                    .unwrap_or_default()
                    .trim()
                    .to_string(),
            )
        })
        .unwrap_or_default()
}

fn unsubscribe_url(headers: Headers<'_>) -> String {
    headers
        .list_unsubscribe()
        .into_iter()
        .flat_map(|list| list.mailboxes())
        .filter_map(|mailbox| mailbox.address())
        .map(str::trim)
        .find(|url| is_http_url(url))
        .unwrap_or_default()
        .to_string()
}

fn text_ids(list: Option<TextList<'_>>) -> Vec<String> {
    list.map(|list| list.iter().map(|id| id.to_string()).collect())
        .unwrap_or_default()
}

/// The plain text body. HTML parts are converted to text by `mail-parser`.
fn text_of(message: &MimeMessage<'_>) -> String {
    let mut out = String::new();
    for body in message.text_bodies() {
        let body = body.trim_end();
        if body.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push_str("\n\n");
        }
        out.push_str(body);
    }
    out
}

/// The HTML body, but only when the message really has a `text/html` part;
/// a plain-text message does not get synthesized HTML.
fn html_of(message: &MimeMessage<'_>) -> Option<String> {
    let mut html = String::new();
    for part in message.root().html_body() {
        if !matches!(part.kind(), PartKind::Html) {
            continue;
        }
        let Some(text) = part.text() else {
            continue;
        };
        if !html.is_empty() {
            html.push_str("\n<br>\n");
        }
        html.push_str(text.trim());
    }
    (!html.is_empty()).then_some(html)
}

fn attachments_of(message: &MimeMessage<'_>) -> Vec<AttachmentMeta> {
    message.attachments().filter_map(attachment_of).collect()
}

fn attachment_of(part: MessagePart<'_>) -> Option<AttachmentMeta> {
    if part.is_multipart() {
        return None;
    }
    let mime = mime_type(&part);
    let name = part
        .attachment_name()
        .map(str::to_string)
        .or_else(|| part.content_id().map(str::to_string))
        .unwrap_or_else(|| fallback_name(&mime));
    let bytes = part_bytes(part);
    Some(AttachmentMeta {
        part_path: part_path(part),
        name,
        mime,
        size: bytes.len() as i64,
        blake3: blake3::hash(&bytes).to_hex().to_string(),
        inline: part.is_inline(),
    })
}

/// Inline images the HTML body can render without asking the network. Keys
/// are Content-IDs without their angle brackets; values are `data:` URIs.
const MAX_INLINE_IMAGE_BYTES: usize = 1024 * 1024;
const MAX_INLINE_TOTAL_BYTES: usize = 8 * 1024 * 1024;

fn inline_images(message: &MimeMessage<'_>) -> HashMap<String, String> {
    let mut images = HashMap::new();
    let mut total = 0usize;
    for part in message.attachments() {
        let mime = mime_type(&part);
        if !mime.starts_with("image/") {
            continue;
        }
        let Some(content_id) = part.content_id() else {
            continue;
        };
        let key = content_id
            .trim()
            .trim_start_matches('<')
            .trim_end_matches('>')
            .to_string();
        if key.is_empty() || images.contains_key(&key) {
            continue;
        }
        let bytes = part_bytes(part);
        if bytes.len() > MAX_INLINE_IMAGE_BYTES
            || total.saturating_add(bytes.len()) > MAX_INLINE_TOTAL_BYTES
        {
            continue;
        }
        total += bytes.len();
        images.insert(
            key,
            format!(
                "data:{mime};base64,{}",
                base64::engine::general_purpose::STANDARD.encode(&bytes)
            ),
        );
    }
    images
}

fn mime_type(part: &MessagePart<'_>) -> String {
    match part.content_type() {
        Some(content) => match content.subtype() {
            Some(subtype) => format!(
                "{}/{}",
                content.ctype().to_ascii_lowercase(),
                subtype.to_ascii_lowercase()
            ),
            None => content.ctype().to_ascii_lowercase(),
        },
        None => "application/octet-stream".to_string(),
    }
}

/// A file name when the part names none. Inline images usually carry a
/// `Content-ID` instead, which is used before this.
fn fallback_name(mime: &str) -> String {
    match mime {
        "text/calendar" => "invite.ics".to_string(),
        "message/rfc822" | "message/global" => "message.eml".to_string(),
        "application/pdf" => "document.pdf".to_string(),
        mime if mime.starts_with("image/") => {
            format!("image.{}", mime.trim_start_matches("image/"))
        }
        _ => "attachment".to_string(),
    }
}

/// The IMAP `BODY` section numbering for a part: `1` is the whole message,
/// children of the first multipart are `1.1`, `1.2`, and a nested
/// `message/rfc822` keeps its container's number for its own root.
fn part_path(part: MessagePart<'_>) -> String {
    if let Some(parent) = part.parent() {
        let base = part_path(parent);
        if parent.is_multipart() {
            let index = parent
                .children()
                .position(|child| child.id() == part.id())
                .unwrap_or_default()
                + 1;
            format!("{base}.{index}")
        } else {
            // The nested message's root has the message/rfc822 part's path.
            base
        }
    } else if let Some(container) = part.message().container() {
        part_path(container)
    } else {
        "1".to_string()
    }
}

fn events_of(message: &MimeMessage<'_>) -> Vec<Event> {
    let mut events = Vec::new();
    for part in message.parts() {
        // Only the message itself, not an attached .eml with its own invite.
        if part.message().id() != 0 {
            continue;
        }
        let name = part
            .attachment_name()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let mime = mime_type(&part);
        if mime != "text/calendar" && mime != "application/ics" && !name.ends_with(".ics") {
            continue;
        }
        events.extend(extract_ics(&part.decoded()));
    }
    events
}

fn thread_key(headers: &ParsedHeaders) -> String {
    let root = headers
        .references
        .first()
        .or_else(|| headers.in_reply_to.first());
    let seed = if let Some(root) = root {
        format!("id:{}", normalize_id(root))
    } else if !headers.message_id.trim().is_empty() {
        // A message with no references starts a thread; its own id is the root
        // its replies will name.
        format!("id:{}", normalize_id(&headers.message_id))
    } else {
        let subject = normalize_subject(&headers.subject);
        if subject.is_empty() {
            format!("subj:|{}", participants(headers).join(","))
        } else {
            format!("subj:{subject}|{}", participants(headers).join(","))
        }
    };
    let digest = blake3::hash(seed.as_bytes()).to_hex().to_string();
    format!("t_{}", &digest[..16])
}

fn participants(headers: &ParsedHeaders) -> Vec<String> {
    let mut people: Vec<String> = headers
        .to
        .iter()
        .chain(headers.cc.iter())
        .map(|contact| contact.addr.trim().to_ascii_lowercase())
        .filter(|addr| !addr.is_empty())
        .collect();
    let from = headers.from_addr.trim().to_ascii_lowercase();
    if !from.is_empty() {
        people.push(from);
    }
    people.sort();
    people.dedup();
    people
}

fn normalize_id(id: &str) -> String {
    id.trim()
        .trim_matches(|ch| ch == '<' || ch == '>')
        .to_ascii_lowercase()
}

fn normalize_subject(subject: &str) -> String {
    let mut subject = subject.trim();
    loop {
        let lower = subject.to_ascii_lowercase();
        let mut stripped = false;
        for prefix in ["re:", "fwd:", "fw:", "aw:", "sv:"] {
            if lower.starts_with(prefix) {
                subject = subject[prefix.len()..].trim_start();
                stripped = true;
                break;
            }
        }
        if !stripped {
            break;
        }
    }
    let mut out = String::with_capacity(subject.len());
    let mut pending_space = false;
    for ch in subject.chars() {
        if ch.is_whitespace() {
            pending_space = true;
            continue;
        }
        if pending_space && !out.is_empty() {
            out.push(' ');
        }
        pending_space = false;
        out.extend(ch.to_lowercase());
    }
    out
}

/// A line that starts the quoted history or the signature, after which
/// [`clean_text`] keeps nothing.
fn is_reply_marker(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.starts_with('>') {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "--" {
        return true;
    }
    if lower.starts_with("----- original message") || lower.starts_with("-----original message") {
        return true;
    }
    lower.ends_with("wrote:") && lower.starts_with("on ")
}

fn split_property(line: &str) -> Option<(&str, &str)> {
    let mut quoted = false;
    for (index, ch) in line.char_indices() {
        match ch {
            '"' => quoted = !quoted,
            ':' if !quoted => return Some((&line[..index], &line[index + 1..])),
            _ => {}
        }
    }
    None
}

fn unfold_lines(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        if (line.starts_with(' ') || line.starts_with('\t')) && !out.is_empty() {
            if let Some(last) = out.last_mut() {
                last.push_str(&line[1..]);
            }
            continue;
        }
        out.push(line.to_string());
    }
    out
}

fn unescape_ics(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('n') | Some('N') => out.push('\n'),
            Some(next) => out.push(next),
            None => out.push('\\'),
        }
    }
    out
}

fn parse_ics_datetime(value: &str, params: &[String]) -> Option<(i64, bool)> {
    let value = value.trim();
    let value = match value.as_bytes().last() {
        Some(&b'Z') | Some(&b'z') => &value[..value.len() - 1],
        _ => value,
    };
    let bytes = value.as_bytes();
    if bytes.len() < 8 || !bytes[..8].iter().all(u8::is_ascii_digit) {
        return None;
    }
    let year = digits(bytes, 0, 4)? as i64;
    let month = digits(bytes, 4, 2)?;
    let day = digits(bytes, 6, 2)?;
    let all_day_param = params.iter().any(|param| param == "VALUE=DATE");
    if bytes.len() == 8 {
        return Some((timestamp(year, month, day, 0, 0, 0)?, true));
    }
    if bytes.get(8) != Some(&b'T') || bytes.len() < 15 {
        return None;
    }
    let hour = digits(bytes, 9, 2)?;
    let minute = digits(bytes, 11, 2)?;
    let second = digits(bytes, 13, 2)?;
    Some((
        timestamp(year, month, day, hour, minute, second)?,
        all_day_param,
    ))
}

fn digits(bytes: &[u8], start: usize, len: usize) -> Option<u32> {
    let slice = bytes.get(start..start + len)?;
    let mut value = 0u32;
    for byte in slice {
        if !byte.is_ascii_digit() {
            return None;
        }
        value = value * 10 + u32::from(byte - b'0');
    }
    Some(value)
}

fn timestamp(year: i64, month: u32, day: u32, hour: u32, minute: u32, second: u32) -> Option<i64> {
    if !(1..=12).contains(&month)
        || day == 0
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + i64::from(hour * 3600 + minute * 60 + second))
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ if leap_year(year) => 29,
        _ => 28,
    }
}

fn leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

/// Howard Hinnant's days from the civil calendar to the Unix epoch, UTC.
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * i64::from(mp) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[derive(Default)]
struct EventDraft {
    title: String,
    starts: Option<i64>,
    ends: Option<i64>,
    all_day: bool,
    location: String,
}

impl EventDraft {
    fn build(self) -> Option<Event> {
        let starts = self.starts?;
        Some(Event {
            title: self.title,
            starts,
            ends: self.ends,
            all_day: self.all_day,
            location: self.location,
        })
    }
}

fn is_http_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

/// The end of a tag that starts at `from`, honouring quotes in attributes.
/// How many bytes the tag scanners may look at, as a multiple of the input.
///
/// Legitimate markup is examined about once; this leaves room for a few stray
/// `<` that scan ahead. Without it a message made of unterminated quoted tags
/// (`<a title="` repeated) makes every `<` scan to the end: quadratic work on
/// data the sender controls.
const TAG_SCAN_FACTOR: usize = 4;

/// The scanning allowance for one sanitize pass.
struct ScanBudget {
    left: usize,
}

impl ScanBudget {
    fn new(input_len: usize) -> Self {
        Self {
            left: input_len.saturating_mul(TAG_SCAN_FACTOR).max(16 * 1024),
        }
    }

    /// Charge one examined byte; false when the allowance is gone.
    fn spend(&mut self) -> bool {
        if self.left == 0 {
            return false;
        }
        self.left -= 1;
        true
    }
}

fn tag_end(bytes: &[u8], from: usize, budget: &mut ScanBudget) -> Option<usize> {
    let mut quote = None;
    let mut i = from;
    while i < bytes.len() {
        if !budget.spend() {
            return None;
        }
        let byte = bytes[i];
        match quote {
            Some(open) if byte == open => quote = None,
            Some(_) => {}
            None if byte == b'"' || byte == b'\'' => quote = Some(byte),
            None if byte == b'>' => return Some(i),
            None => {}
        }
        i += 1;
    }
    None
}

fn tag_name(html: &str, start: usize) -> Option<&str> {
    let bytes = html.as_bytes();
    let mut i = start + 1;
    if bytes.get(i) == Some(&b'/') {
        i += 1;
    }
    let name_start = i;
    while i < bytes.len() && is_name_byte(bytes[i]) {
        i += 1;
    }
    (i > name_start).then_some(&html[name_start..i])
}

fn is_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b':' | b'.')
}

fn find_ignore_ascii_case(haystack: &str, needle: &str, from: usize) -> Option<usize> {
    let haystack = haystack.as_bytes();
    let needle = needle.as_bytes();
    if needle.is_empty() || needle.len() > haystack.len() || from > haystack.len() - needle.len() {
        return None;
    }
    (from..=haystack.len() - needle.len())
        .find(|&index| haystack[index..index + needle.len()].eq_ignore_ascii_case(needle))
}

/// The content end (start of the closing tag) and the index just past the
/// closing tag. A missing closing tag runs to the end of the input.
fn element_bounds(
    html: &str,
    content_start: usize,
    name: &str,
    budget: &mut ScanBudget,
) -> (usize, usize) {
    let needle = format!("</{name}");
    match find_ignore_ascii_case(html, &needle, content_start) {
        Some(start) => (
            start,
            tag_end(html.as_bytes(), start + 1, budget).map_or(html.len(), |end| end + 1),
        ),
        None => (html.len(), html.len()),
    }
}

struct Attr<'a> {
    name: &'a str,
    value: Option<&'a str>,
    start: usize,
    end: usize,
}

fn attributes(tag: &str) -> Vec<Attr<'_>> {
    let bytes = tag.as_bytes();
    let mut i = 1;
    if bytes.get(i) == Some(&b'/') {
        i += 1;
    }
    while i < bytes.len() && is_name_byte(bytes[i]) {
        i += 1;
    }

    let mut attrs = Vec::new();
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] == b'>' {
            break;
        }
        let start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && !matches!(bytes[i], b'=' | b'>' | b'/')
        {
            i += 1;
        }
        if i == start {
            i += 1;
            continue;
        }
        let name = &tag[start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let mut value = None;
        if bytes.get(i) == Some(&b'=') {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if bytes.get(i) == Some(&b'"') || bytes.get(i) == Some(&b'\'') {
                let quote = bytes[i];
                i += 1;
                let value_start = i;
                while i < bytes.len() && bytes[i] != quote {
                    i += 1;
                }
                value = Some(&tag[value_start..i]);
                if i < bytes.len() {
                    i += 1;
                }
            } else {
                let value_start = i;
                while i < bytes.len()
                    && !bytes[i].is_ascii_whitespace()
                    && bytes[i] != b'>'
                    && !(bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'>'))
                {
                    i += 1;
                }
                value = Some(&tag[value_start..i]);
            }
        }
        attrs.push(Attr {
            name,
            value,
            start,
            end: i,
        });
    }
    attrs
}

fn scrub_tag(tag: &str, images: &HashMap<String, String>) -> String {
    let bytes = tag.as_bytes();
    let mut i = 1;
    if bytes.get(i) == Some(&b'/') {
        i += 1;
    }
    let name_start = i;
    while i < bytes.len() && is_name_byte(bytes[i]) {
        i += 1;
    }
    let tag_name = tag[name_start..i].to_ascii_lowercase();
    let mut out = String::with_capacity(tag.len());
    out.push_str(&tag[..i]);
    for attr in attributes(tag) {
        let lower = attr.name.to_ascii_lowercase();
        if lower.starts_with("on")
            || matches!(
                lower.as_str(),
                "srcdoc" | "srcset" | "formaction" | REMOTE_IMAGE_ATTR
            )
        {
            continue;
        }
        let Some(value) = attr.value else {
            out.push(' ');
            out.push_str(attr.name);
            continue;
        };
        let trimmed = value.trim();
        if is_script_url(trimmed) {
            continue;
        }
        let cid = trimmed
            .get(..4)
            .filter(|prefix| prefix.eq_ignore_ascii_case("cid:"))
            .map(|_| &trimmed[4..]);
        if lower == "src"
            && let Some(cid) = cid
            && let Some(data) = images.get(cid.trim().trim_start_matches('<').trim_end_matches('>'))
        {
            out.push(' ');
            out.push_str(attr.name);
            out.push_str("=\"");
            out.push_str(data);
            out.push('"');
            continue;
        }
        if matches!(lower.as_str(), "src" | "poster" | "background" | "data")
            && is_remote_url(trimmed)
        {
            // A web image in the body keeps its tag and its alt text, but the
            // address waits in `data-remote-src` until the reader asks the
            // frame to load images. Nothing in the frame can follow it on its
            // own: scripts never run there, and its policy allows no host.
            if tag_name == "img" && lower == "src" {
                out.push(' ');
                out.push_str(REMOTE_IMAGE_ATTR);
                out.push_str("=\"");
                out.push_str(&escape_attribute(&decode_entities(trimmed)));
                out.push('"');
            }
            continue;
        }
        // An `href` is a link on `a`/`area`; everywhere else (`image`, `use`,
        // `xlink:href`) it loads a resource, so a remote one is stripped.
        let is_remote_href = (lower == "href" || lower.ends_with(":href"))
            && !matches!(tag_name.as_str(), "a" | "area")
            && is_remote_url(trimmed);
        if is_remote_href {
            continue;
        }
        if lower == "style" {
            let css = scrub_css(value);
            if css.trim().is_empty() {
                continue;
            }
            out.push(' ');
            out.push_str(attr.name);
            out.push_str("=\"");
            out.push_str(&css.replace('"', "&#34;"));
            out.push('"');
            continue;
        }
        out.push(' ');
        out.push_str(&tag[attr.start..attr.end]);
    }
    if tag[..tag.len() - 1].trim_end().ends_with('/') {
        out.push('/');
    }
    out.push('>');
    out
}

/// Put a value into a double-quoted attribute so the browser reads back the
/// same address: one `&` escape, whatever entities the sender used.
fn escape_attribute(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Remove `@import` rules and remote `url(...)` values from a CSS fragment.
fn scrub_css(css: &str) -> String {
    let lower = css.to_ascii_lowercase();
    let bytes = css.as_bytes();
    let mut out = String::with_capacity(css.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if lower[i..].starts_with("@import") {
            let mut end = i + "@import".len();
            while end < bytes.len() && bytes[end] != b';' && bytes[end] != b'}' {
                end += 1;
            }
            if bytes.get(end) == Some(&b';') {
                end += 1;
            }
            i = end;
            continue;
        }
        if lower[i..].starts_with("url(") {
            let start = i;
            let mut end = i + 4;
            let mut quote = None;
            while end < bytes.len() {
                let byte = bytes[end];
                match quote {
                    Some(open) if byte == open => quote = None,
                    None if byte == b'"' || byte == b'\'' => quote = Some(byte),
                    None if byte == b')' => break,
                    _ => {}
                }
                end += 1;
            }
            let inner = css[start + 4..end.min(css.len())]
                .trim()
                .trim_matches(|ch| ch == '"' || ch == '\'');
            if is_remote_url(inner) {
                out.push_str("url()");
            } else {
                out.push_str(&css[start..(end + 1).min(css.len())]);
            }
            i = (end + 1).min(css.len());
            continue;
        }
        let Some(ch) = css[i..].chars().next() else {
            break;
        };
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_remote_url(url: &str) -> bool {
    // Attributes may hide the scheme behind entities or embed whitespace;
    // browsers still follow it, so decode and compact before looking.
    let decoded = decode_entities(url);
    let compact: String = decoded
        .chars()
        .filter(|ch| !ch.is_whitespace() && !ch.is_control())
        .collect();
    let lower = compact.to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("//")
        || lower.starts_with("\\\\")
}

fn is_script_url(url: &str) -> bool {
    let decoded = decode_entities(url);
    let compact: String = decoded
        .chars()
        .filter(|ch| !ch.is_whitespace() && !ch.is_control())
        .collect();
    let lower = compact.to_ascii_lowercase();
    lower.starts_with("javascript:")
        || lower.starts_with("vbscript:")
        || lower.starts_with("data:text/html")
}

/// Decode just enough HTML entities to read a URL the way a browser will:
/// the ones that can hide a scheme, plus the ones that change how the value
/// is escaped back into an attribute.
///
/// An entity name is short. The scan is bounded to a small window so a value
/// made of thousands of bare `&` characters cannot make every `&` search the
/// rest of the string (a quadratic stall on one crafted message).
fn decode_entities(value: &str) -> String {
    const MAX_ENTITY_BYTES: usize = 64;
    let mut out = String::with_capacity(value.len());
    let bytes = value.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'&' {
            let Some(ch) = value[i..].chars().next() else {
                break;
            };
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }
        let window_end = (i + 1 + MAX_ENTITY_BYTES).min(bytes.len());
        let semicolon = bytes[i + 1..window_end]
            .iter()
            .position(|&byte| byte == b';')
            .map(|offset| i + 1 + offset);
        let Some(semicolon) = semicolon else {
            out.push('&');
            i += 1;
            continue;
        };
        let entity = &value[i + 1..semicolon];
        let decoded = if let Some(hex) = entity
            .strip_prefix("#x")
            .or_else(|| entity.strip_prefix("#X"))
        {
            u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
        } else if let Some(dec) = entity.strip_prefix('#') {
            dec.parse::<u32>().ok().and_then(char::from_u32)
        } else {
            match entity.to_ascii_lowercase().as_str() {
                "colon" => Some(':'),
                "sol" => Some('/'),
                "tab" => Some('\t'),
                "newline" => Some('\n'),
                "amp" => Some('&'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "lt" => Some('<'),
                "gt" => Some('>'),
                _ => None,
            }
        };
        match decoded {
            Some(ch) => {
                out.push(ch);
                i = semicolon + 1;
            }
            None => {
                out.push('&');
                i += 1;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_eml_refuses_a_frame_above_the_cap() {
        let raw = b"From: Ann <ann@example.com>\r\n\r\nhello";
        let packed = compress(raw);
        assert_eq!(export_eml(&packed), raw.to_vec());
        let frame = || zstd::stream::Decoder::new(&packed[..]).unwrap();
        assert!(decode_capped(frame(), 8).is_none());
        assert_eq!(decode_capped(frame(), 4096).unwrap(), raw.to_vec());
        // A blob that is not zstd is assumed to already be the message.
        assert_eq!(export_eml(raw), raw.to_vec());
    }

    #[test]
    fn multipart_alternative_parses_headers_text_and_html() {
        let raw = concat!(
            "From: Maria Chen <maria@chenbuilds.example>\r\n",
            "To: Jo Builder <jo@example.com>\r\n",
            "Cc: Accounts <accounts@chenbuilds.example>\r\n",
            "Subject: Kitchen quote and timeline\r\n",
            "Date: Fri, 27 Nov 2026 10:00:00 +0100\r\n",
            "Message-ID: <quote-1@chenbuilds.example>\r\n",
            "References: <quote-root@chenbuilds.example>\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/alternative; boundary=\"b\"\r\n",
            "\r\n",
            "--b\r\n",
            "Content-Type: text/plain; charset=utf-8\r\n",
            "\r\n",
            "Thanks for the call.\r\n",
            "On Mon, Nov 2, 2026 at 9:00 AM Ann <ann@example.com> wrote:\r\n",
            "> old quote\r\n",
            "-- \r\n",
            "Maria\r\n",
            "--b\r\n",
            "Content-Type: text/html; charset=utf-8\r\n",
            "\r\n",
            "<p>Thanks for the call.</p><script>alert(1)</script>\r\n",
            "<img src=\"https://tracker.example/p.gif\">\r\n",
            "<img src=\"cid:logo\">\r\n",
            "--b--\r\n",
        );

        let parsed = parse(raw.as_bytes());
        assert_eq!(parsed.headers.subject, "Kitchen quote and timeline");
        assert_eq!(parsed.headers.from_name, "Maria Chen");
        assert_eq!(parsed.headers.from_addr, "maria@chenbuilds.example");
        assert_eq!(parsed.headers.to[0].addr, "jo@example.com");
        assert_eq!(parsed.headers.cc[0].name, "Accounts");
        assert_eq!(parsed.headers.message_id, "quote-1@chenbuilds.example");
        assert_eq!(parsed.headers.references.len(), 1);
        assert_eq!(parsed.headers.date, 1_795_770_000);
        assert!(parsed.thread_key.starts_with("t_"));
        assert!(parsed.text.contains("Thanks for the call."));
        assert!(parsed.text.contains("old quote"), "raw text keeps history");

        let html = parsed.html.as_deref().expect("an HTML part");
        assert!(html.contains("Thanks for the call."));
        assert!(!html.contains("<script"), "scripts are removed: {html}");
        assert!(
            html.contains("data-remote-src=\"https://tracker.example/p.gif\""),
            "a web image keeps its address for the reader: {html}"
        );
        assert!(
            !html.contains(" src=\"https://tracker.example"),
            "the frame cannot load a web image on its own: {html}"
        );
        assert!(html.contains("cid:logo"), "inline images stay");

        let clean = clean_text(&parsed);
        assert!(clean.contains("Thanks for the call."));
        assert!(
            !clean.contains("old quote"),
            "quoted history is cut: {clean}"
        );
        assert!(!clean.contains("Maria"), "the signature is cut: {clean}");
        assert!(snippet(&parsed).chars().count() <= SNIPPET_CHARS);
    }

    #[test]
    fn an_inline_image_is_rendered_from_the_message_itself() {
        let raw = concat!(
            "From: Maria <maria@chenbuilds.example>\r\n",
            "To: Jo <jo@example.com>\r\n",
            "Subject: Logo\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/related; boundary=\"m\"\r\n",
            "\r\n",
            "--m\r\n",
            "Content-Type: text/html; charset=utf-8\r\n",
            "\r\n",
            "<p>Hello <img src=\"cid:logo@chenbuilds\"></p>\r\n",
            "--m\r\n",
            "Content-Type: image/png\r\n",
            "Content-ID: <logo@chenbuilds>\r\n",
            "Content-Transfer-Encoding: base64\r\n",
            "\r\n",
            "iVBORw0KGgo=\r\n",
            "--m--\r\n",
        );

        let parsed = parse(raw.as_bytes());
        let html = parsed.html.as_deref().expect("an HTML part");
        assert!(
            html.contains("data:image/png;base64,"),
            "the inline image is embedded: {html}"
        );
        assert!(
            !html.contains("cid:logo"),
            "the cid URL is replaced: {html}"
        );
    }

    #[test]
    fn non_ascii_attachment_filename_is_decoded() {
        let raw = concat!(
            "From: Maria <maria@chenbuilds.example>\r\n",
            "To: Jo <jo@example.com>\r\n",
            "Subject: Quote attached\r\n",
            "Message-ID: <quote-2@chenbuilds.example>\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/mixed; boundary=\"m\"\r\n",
            "\r\n",
            "--m\r\n",
            "Content-Type: text/plain; charset=utf-8\r\n",
            "\r\n",
            "See the quote.\r\n",
            "--m\r\n",
            "Content-Type: application/pdf; name=\"=?UTF-8?B?UmFwcG9ydCDDqXTDqS5wZGY=?=\"\r\n",
            "Content-Disposition: attachment; filename=\"=?UTF-8?B?UmFwcG9ydCDDqXTDqS5wZGY=?=\"\r\n",
            "Content-Transfer-Encoding: base64\r\n",
            "\r\n",
            "JVBERi0xLjQK\r\n",
            "--m--\r\n",
        );

        let parsed = parse(raw.as_bytes());
        assert_eq!(parsed.attachments.len(), 1);
        let attachment = &parsed.attachments[0];
        assert_eq!(attachment.name, "Rapport été.pdf");
        assert_eq!(attachment.mime, "application/pdf");
        assert_eq!(attachment.part_path, "1.2");
        assert_eq!(attachment.size, 9);
        assert!(!attachment.inline);
        assert_eq!(attachment.blake3.len(), 64);
        assert!(attachment.blake3.chars().all(|ch| ch.is_ascii_hexdigit()));
        assert_eq!(
            attachment_bytes(raw.as_bytes(), &attachment.part_path),
            Some(b"%PDF-1.4\n".to_vec())
        );
    }

    #[test]
    fn an_attached_email_keeps_its_bytes() {
        let raw = concat!(
            "From: Ann <ann@example.com>\r\n",
            "To: Bob <bob@example.com>\r\n",
            "Subject: Fwd: lunch\r\n",
            "Message-ID: <fwd-1@example.com>\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/mixed; boundary=\"f\"\r\n",
            "\r\n",
            "--f\r\n",
            "Content-Type: text/plain; charset=utf-8\r\n",
            "\r\n",
            "See below.\r\n",
            "--f\r\n",
            "Content-Type: message/rfc822\r\n",
            "Content-Disposition: attachment; filename=\"lunch.eml\"\r\n",
            "\r\n",
            "From: Bob <bob@example.com>\r\n",
            "Subject: Inner lunch\r\n",
            "Message-ID: <inner-1@example.com>\r\n",
            "\r\n",
            "Inner body.\r\n",
            "--f--\r\n",
        );

        let parsed = parse(raw.as_bytes());
        assert_eq!(parsed.attachments.len(), 1);
        let attachment = &parsed.attachments[0];
        assert_eq!(attachment.name, "lunch.eml");
        assert_eq!(attachment.mime, "message/rfc822");
        assert!(attachment.size > 0);
        let bytes = attachment_bytes(raw.as_bytes(), &attachment.part_path).expect("the part");
        let text = String::from_utf8(bytes).expect("UTF-8 message");
        assert!(text.contains("Subject: Inner lunch"));
        assert!(text.contains("Inner body."));
    }

    #[test]
    fn calendar_invite_becomes_an_event() {
        let ics = concat!(
            "BEGIN:VCALENDAR\r\n",
            "VERSION:2.0\r\n",
            "METHOD:REQUEST\r\n",
            "BEGIN:VEVENT\r\n",
            "UID:flight-1\r\n",
            "SUMMARY:Flight to Oslo\\, gate B12\r\n",
            "DTSTART:20261105T090000Z\r\n",
            "DTEND:20261105T110000Z\r\n",
            "LOCATION:Gate B12\\, Terminal 2\r\n",
            "END:VEVENT\r\n",
            "END:VCALENDAR\r\n",
        );

        let raw = format!(
            concat!(
                "From: Rail Co <rail@example.com>\r\n",
                "To: Jo <jo@example.com>\r\n",
                "Subject: Your flight\r\n",
                "Message-ID: <flight-1@example.com>\r\n",
                "MIME-Version: 1.0\r\n",
                "Content-Type: multipart/mixed; boundary=\"c\"\r\n",
                "\r\n",
                "--c\r\n",
                "Content-Type: text/plain; charset=utf-8\r\n",
                "\r\n",
                "Your flight is booked.\r\n",
                "--c\r\n",
                "Content-Type: text/calendar; charset=utf-8; method=REQUEST\r\n",
                "Content-Disposition: attachment; filename=\"invite.ics\"\r\n",
                "\r\n",
                "{ics}",
                "--c--\r\n",
            ),
            ics = ics
        );

        let parsed = parse(raw.as_bytes());
        assert_eq!(parsed.events.len(), 1);
        let event = &parsed.events[0];
        assert_eq!(event.title, "Flight to Oslo, gate B12");
        assert_eq!(event.location, "Gate B12, Terminal 2");
        assert!(!event.all_day);
        assert_eq!(event.starts, 1_793_869_200);
        assert_eq!(event.ends, Some(1_793_876_400));
    }

    #[test]
    fn all_day_events_and_cancelled_invites() {
        let ics = concat!(
            "BEGIN:VCALENDAR\r\n",
            "BEGIN:VEVENT\r\n",
            "SUMMARY:Birthday\r\n",
            "DTSTART;VALUE=DATE:20261201\r\n",
            "END:VEVENT\r\n",
            "BEGIN:VEVENT\r\n",
            "SUMMARY:Cancelled lunch\r\n",
            "STATUS:CANCELLED\r\n",
            "DTSTART:20261202T120000Z\r\n",
            "END:VEVENT\r\n",
            "END:VCALENDAR\r\n",
        );

        let events = extract_ics(ics.as_bytes());
        assert_eq!(events.len(), 1);
        assert!(events[0].all_day);
        assert_eq!(events[0].title, "Birthday");
        assert_eq!(events[0].starts, 1_796_083_200);
        assert_eq!(events[0].ends, None);
    }

    #[test]
    fn folded_calendar_lines_are_read() {
        let ics = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Planning \r\n meeting\r\nDTSTART:20261110T083000\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        let events = extract_ics(ics.as_bytes());
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].title, "Planning meeting");
        assert_eq!(events[0].starts, 1_794_299_400);
    }

    #[test]
    fn sanitizer_removes_scripts_forms_and_remote_styles() {
        let html = concat!(
            "<p style=\"color:red\">Hello</p>",
            "<script>alert(1)</script>",
            "<form action=\"https://example/post\"><input name=\"q\"></form>",
            "<img src=\"https://tracker.example/p.gif\">",
            "<img src=\"cid:logo\">",
            "<a href=\"javascript:alert(1)\" onclick=\"x()\">bad</a>",
            "<style>@import url(\"https://example/a.css\");",
            "p { background: url(https://example/b.png) }</style>",
        );
        let clean = sanitize_html(html);
        assert!(!clean.contains("<script"), "{clean}");
        assert!(!clean.contains("alert(1)"), "{clean}");
        assert!(!clean.contains("<form"), "{clean}");
        assert!(!clean.contains("<input"), "{clean}");
        assert!(
            clean.contains("data-remote-src=\"https://tracker.example/p.gif\""),
            "the web image address is parked, not dropped: {clean}"
        );
        assert!(!clean.contains(" src=\"https://tracker.example"), "{clean}");
        assert!(clean.contains("cid:logo"), "{clean}");
        assert!(!clean.contains("javascript:"), "{clean}");
        assert!(!clean.contains("onclick"), "{clean}");
        assert!(!clean.contains("@import"), "{clean}");
        assert!(!clean.contains("example/a.css"), "{clean}");
        assert!(!clean.contains("example/b.png"), "{clean}");
        assert!(clean.contains("<style>"), "{clean}");
        assert!(clean.contains("<p style=\"color:red\">"), "{clean}");
    }

    #[test]
    fn a_web_image_address_reads_back_as_the_sender_wrote_it() {
        let clean = sanitize_html(
            "<img src=\"https://example/i.png?a=1&amp;b=2\">\
             <img src=\"https://example/q.png?a=1&b=&quot;2&quot;\">",
        );
        assert!(
            clean.contains("data-remote-src=\"https://example/i.png?a=1&amp;b=2\""),
            "{clean}"
        );
        // A quote in the address cannot end the attribute early, and an entity
        // is escaped exactly once, so the frame reads the same URL.
        assert!(
            clean.contains("data-remote-src=\"https://example/q.png?a=1&amp;b=&quot;2&quot;\""),
            "{clean}"
        );
    }

    #[test]
    fn the_sender_cannot_choose_the_parked_address() {
        let clean = sanitize_html(
            "<img data-remote-src=\"https://attacker.example/x.png\" src=\"https://tracker.example/p.gif\">\
             <div DATA-REMOTE-SRC=\"https://attacker.example/y.png\">text</div>",
        );
        assert!(!clean.contains("attacker.example"), "{clean}");
        assert!(
            clean.contains("data-remote-src=\"https://tracker.example/p.gif\""),
            "{clean}"
        );
    }

    #[test]
    fn only_images_keep_a_web_address() {
        let clean = sanitize_html(concat!(
            "<video src=\"https://example/v.mp4\" poster=\"https://example/p.jpg\"></video>",
            "<table background=\"https://example/b.png\"><tr><td>text</td></tr></table>",
            "<picture><source srcset=\"https://example/s.png 2x\"><img src=\"cid:logo\"></picture>",
        ));
        assert!(!clean.contains("example/v.mp4"), "{clean}");
        assert!(!clean.contains("example/p.jpg"), "{clean}");
        assert!(!clean.contains("example/b.png"), "{clean}");
        assert!(!clean.contains("example/s.png"), "{clean}");
    }

    #[test]
    fn unterminated_tags_cannot_make_the_sanitizer_scan_forever() {
        // Every `<a title="` asks for the next `>` that never comes. Without a
        // budget each one scanned the whole rest of the message.
        let html = "<a title=\"".repeat(50_000);
        let clean = sanitize_html(&html);
        assert!(
            !clean.contains('<'),
            "every unterminated tag is escaped text"
        );
        assert!(clean.contains("&lt;a title="));
    }

    #[test]
    fn an_exhausted_scan_budget_refuses_to_look() {
        let mut budget = ScanBudget { left: 1 };
        assert!(budget.spend());
        assert!(!budget.spend());
        assert_eq!(tag_end(b"<p>", 0, &mut budget), None);
    }

    #[test]
    fn zstd_round_trip_and_uncompressed_fallback() {
        let raw = b"Subject: Hi\r\n\r\nHello\r\n";
        let compressed = compress(raw);
        assert_ne!(compressed, raw.to_vec());
        assert_eq!(export_eml(&compressed), raw.to_vec());
        assert_eq!(export_eml(raw), raw.to_vec());
    }

    #[test]
    fn replies_follow_the_references_root() {
        let first = concat!(
            "From: Ann <ann@example.com>\r\n",
            "To: Bob <bob@example.com>\r\n",
            "Subject: Lunch\r\n",
            "Message-ID: <lunch-1@example.com>\r\n",
            "\r\n",
            "Lunch?\r\n",
        );
        let reply = concat!(
            "From: Bob <bob@example.com>\r\n",
            "To: Ann <ann@example.com>\r\n",
            "Subject: Re: Lunch\r\n",
            "Message-ID: <lunch-2@example.com>\r\n",
            "References: <lunch-1@example.com>\r\n",
            "\r\n",
            "Yes.\r\n",
        );
        let first = parse(first.as_bytes());
        let reply = parse(reply.as_bytes());
        assert_eq!(first.thread_key, reply.thread_key);
        assert!(first.thread_key.starts_with("t_"));
    }

    #[test]
    fn subscriptions_keep_the_web_unsubscribe_link() {
        let raw = concat!(
            "From: The Daily Brief <news@dailybrief.example>\r\n",
            "To: Jo <jo@example.com>\r\n",
            "Subject: Today\r\n",
            "Message-ID: <brief-1@dailybrief.example>\r\n",
            "List-ID: The Daily Brief <news.dailybrief.example>\r\n",
            "List-Unsubscribe: <mailto:leave@dailybrief.example>, <https://dailybrief.example/unsub>\r\n",
            "\r\n",
            "The news.\r\n",
        );
        let parsed = parse(raw.as_bytes());
        assert_eq!(parsed.headers.list_id, "news.dailybrief.example");
        assert_eq!(
            parsed.headers.list_unsubscribe,
            "https://dailybrief.example/unsub"
        );
    }

    #[test]
    fn messages_without_ids_fall_back_to_subject_and_people() {
        let one = concat!(
            "From: Ann <ann@example.com>\r\n",
            "To: Bob <bob@example.com>\r\n",
            "Subject: Lunch\r\n",
            "\r\n",
            "One\r\n",
        );
        let two = concat!(
            "From: Bob <bob@example.com>\r\n",
            "To: Ann <ann@example.com>\r\n",
            "Subject: RE:  Lunch\r\n",
            "\r\n",
            "Two\r\n",
        );
        assert_eq!(
            parse(one.as_bytes()).thread_key,
            parse(two.as_bytes()).thread_key
        );
    }

    #[test]
    fn bare_ampersands_do_not_scan_the_rest_of_the_value() {
        let value = "&".repeat(100_000);
        let decoded = decode_entities(&value);
        assert_eq!(decoded.len(), value.len());
    }
}

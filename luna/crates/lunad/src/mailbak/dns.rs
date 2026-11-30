// Owned by task A4.
//! MX, SRV and autoconfig lookups for the email backup setup wizard.
//!
//! Luna ships as a static musl binary whose resolver cannot ask for MX
//! records, so this module builds DNS queries by hand. It reads the resolver
//! list from `/etc/resolv.conf`, asks over UDP and retries over TCP when the
//! answer was truncated. There is no DNSSEC: the answer only decides which
//! provider a domain looks like and which server to try, and the person can
//! always pick the generic provider instead.
//!
//! Every call here blocks. The setup route runs it on a worker thread.
//!
//! A failed MX lookup becomes [`MailbakError::NoMailServers`]: the address
//! check exposes no other error, and a typo, an offline Luna and a domain
//! without mail servers all mean "there is nothing to connect to here". The
//! real reason goes to the debug log.

use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream, UdpSocket};
use std::time::Duration;

use rand_core::{OsRng, RngCore};

use super::errors::MailbakError;

/// DNS record types this module asks for.
const TYPE_MX: u16 = 15;
const TYPE_SRV: u16 = 33;
/// The internet class. Every query and answer here uses it.
const CLASS_IN: u16 = 1;

/// The longest compression-pointer chain accepted.
const MAX_POINTER_HOPS: u32 = 16;
/// A name is at most 255 bytes on the wire; stop a pointer chain from growing one.
const MAX_NAME_BYTES: usize = 255;
/// Real MX and SRV sets are tiny. Anything larger is not worth the loop.
const MAX_RECORDS: usize = 64;
/// One UDP datagram. Without EDNS a server stops at 512 bytes; the larger
/// buffer accepts servers that send more, and the TC bit covers the rest.
const MAX_UDP_BYTES: usize = 4096;

/// Every resolver listens on 53.
const DNS_PORT: u16 = 53;
/// Used when `/etc/resolv.conf` names none.
const FALLBACK_NAMESERVER: IpAddr = IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1));
/// glibc also asks at most three nameservers before giving up.
const MAX_NAMESERVERS: usize = 3;

/// Autoconfig is one small XML file on the domain's own server.
const AUTOCONFIG_TIMEOUT: Duration = Duration::from_secs(10);
const AUTOCONFIG_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const AUTOCONFIG_MAX_BYTES: u64 = 512 * 1024;

/// One mail exchanger, as `dig example.com MX` shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mx {
    /// Lower is tried first.
    pub preference: u16,
    /// Lower-case host name, without the trailing dot.
    pub host: String,
}

/// One `_imaps._tcp` or `_imap._tcp` service entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Srv {
    /// Lower is tried first.
    pub priority: u16,
    /// Higher is tried first among equal priorities.
    pub weight: u16,
    pub port: u16,
    /// Lower-case host name, without the trailing dot.
    pub target: String,
}

/// How an IMAP server is reached. The setup API spells these `"tls"`,
/// `"starttls"` and `"none"` in its `server.security` field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Security {
    /// TLS from the first byte (port 993).
    Tls,
    /// STARTTLS upgrade on a plain port (usually 143).
    StartTls,
    /// No TLS. Only a server whose fingerprint the person trusted uses this.
    None,
}

impl Security {
    /// The spelling the setup API uses.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tls => "tls",
            Self::StartTls => "starttls",
            Self::None => "none",
        }
    }
}

/// The IMAP settings a domain publishes in its autoconfig file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Autoconfig {
    /// Lower-case host name, without the trailing dot.
    pub host: String,
    pub port: u16,
    pub security: Security,
}

/// Look up `domain`'s MX records.
///
/// Returns them lowest preference first, with lower-case hosts and no trailing
/// dot. `timeout` bounds each network step (one UDP exchange, or the TCP retry
/// after a truncated answer). No records, an NXDOMAIN answer, a null MX
/// (`0 .`) and a resolver that never answers all give `NoMailServers`.
pub fn lookup_mx(domain: &str, timeout: Duration) -> Result<Vec<Mx>, MailbakError> {
    let domain = normalize_domain(domain);
    if !is_queryable(&domain) {
        return Err(MailbakError::NoMailServers { domain });
    }
    let reply = query(&domain, TYPE_MX, timeout).map_err(|err| {
        tracing::debug!(domain = %domain, error = %err, "MX lookup failed");
        MailbakError::NoMailServers {
            domain: domain.clone(),
        }
    })?;
    mail_servers(&domain, &reply)
}

/// Look up the SRV records under `name`, for example `_imaps._tcp.example.com`.
///
/// This is a best-effort guess for the generic provider: an unreachable
/// resolver, no records and a broken answer all return an empty list, and the
/// caller falls through to `imap.<domain>` and `mail.<domain>`.
pub fn lookup_srv(name: &str, timeout: Duration) -> Vec<Srv> {
    let name = normalize_domain(name);
    if !is_queryable(&name) {
        return Vec::new();
    }
    let reply = match query(&name, TYPE_SRV, timeout) {
        Ok(reply) => reply,
        Err(err) => {
            tracing::debug!(name = %name, error = %err, "SRV lookup failed");
            return Vec::new();
        }
    };
    if reply.rcode != 0 {
        return Vec::new();
    }
    srvs(&reply)
}

/// Read `https://autoconfig.<domain>/mail/config-v1.1.xml`.
///
/// The file lives on the domain's own server, so the person's domain is never
/// sent to a settings database. `None` means there is no usable file: missing,
/// not XML, no `incomingServer type="imap"`, or an unsupported socket type.
pub fn fetch_autoconfig(domain: &str) -> Option<Autoconfig> {
    let domain = normalize_domain(domain);
    if !is_queryable(&domain) {
        return None;
    }
    let url = format!("https://autoconfig.{domain}/mail/config-v1.1.xml");
    let mut response = match ureq::get(&url)
        .config()
        .timeout_global(Some(AUTOCONFIG_TIMEOUT))
        .timeout_connect(Some(AUTOCONFIG_CONNECT_TIMEOUT))
        .http_status_as_error(false)
        .build()
        .header("User-Agent", "Luna")
        .call()
    {
        Ok(response) => response,
        Err(err) => {
            tracing::debug!(url = %url, error = %err, "could not fetch the domain's autoconfig file");
            return None;
        }
    };
    let status = response.status().as_u16();
    if status != 200 {
        tracing::debug!(url = %url, status = %status, "the domain has no autoconfig file");
        return None;
    }
    let body = match response
        .body_mut()
        .with_config()
        .limit(AUTOCONFIG_MAX_BYTES)
        .read_to_string()
    {
        Ok(body) => body,
        Err(err) => {
            tracing::debug!(url = %url, error = %err, "could not read the domain's autoconfig file");
            return None;
        }
    };
    parse_autoconfig(&body)
}

/// Why a DNS exchange produced nothing usable. Only the debug log sees this.
#[derive(Debug)]
enum LookupError {
    NoNameserver,
    Io(std::io::Error),
    Malformed(&'static str),
    ServerFailure(u8),
}

impl std::fmt::Display for LookupError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoNameserver => f.write_str("there is no nameserver to ask"),
            Self::Io(err) => write!(f, "{err}"),
            Self::Malformed(why) => write!(f, "unusable DNS answer: {why}"),
            Self::ServerFailure(rcode) => {
                write!(f, "the nameserver answered with rcode {rcode}")
            }
        }
    }
}

impl From<std::io::Error> for LookupError {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err)
    }
}

type Lookup<T> = Result<T, LookupError>;

/// The records this module understands. Everything else is skipped.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Record {
    Mx {
        preference: u16,
        host: String,
    },
    Srv {
        priority: u16,
        weight: u16,
        port: u16,
        target: String,
    },
}

/// The parts of a DNS response the setup code needs.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Reply {
    rcode: u8,
    answers: Vec<Record>,
}

/// Ask the configured nameservers until one gives a usable answer.
fn query(name: &str, qtype: u16, timeout: Duration) -> Lookup<Reply> {
    let id = OsRng.next_u32() as u16;
    let packet = build_query(id, name, qtype)?;
    let servers = nameservers();
    let mut last = LookupError::NoNameserver;
    for server in &servers {
        match ask_udp(server, &packet, timeout) {
            Ok(bytes) => {
                let bytes = if is_truncated(&bytes) {
                    match ask_tcp(server, &packet, timeout) {
                        Ok(full) => full,
                        Err(err) => {
                            tracing::debug!(
                                server = %server,
                                error = %err,
                                "TCP retry after a truncated answer failed"
                            );
                            last = err;
                            continue;
                        }
                    }
                } else {
                    bytes
                };
                match parse_response(&bytes, id, name, qtype) {
                    Ok(reply) if reply.rcode == 0 || reply.rcode == 3 => return Ok(reply),
                    Ok(reply) => {
                        tracing::debug!(
                            server = %server,
                            rcode = %reply.rcode,
                            "the nameserver did not answer"
                        );
                        last = LookupError::ServerFailure(reply.rcode);
                    }
                    Err(err) => {
                        tracing::debug!(server = %server, error = %err, "could not read the DNS answer");
                        last = err;
                    }
                }
            }
            Err(err) => {
                tracing::debug!(server = %server, error = %err, "the nameserver did not answer");
                last = err;
            }
        }
    }
    Err(last)
}

/// True when the TC bit says the UDP answer was cut short.
fn is_truncated(message: &[u8]) -> bool {
    message.len() >= 4 && (u16::from_be_bytes([message[2], message[3]]) & 0x0200) != 0
}

/// Build one standard query: header, one question, recursion desired.
fn build_query(id: u16, name: &str, qtype: u16) -> Lookup<Vec<u8>> {
    let name = name.trim_end_matches('.');
    if name.is_empty() || name.len() > 253 {
        return Err(LookupError::Malformed("the name is empty or too long"));
    }
    let mut packet = Vec::with_capacity(12 + name.len() + 2 + 4);
    packet.extend_from_slice(&id.to_be_bytes());
    packet.extend_from_slice(&0x0100u16.to_be_bytes());
    packet.extend_from_slice(&1u16.to_be_bytes());
    packet.extend_from_slice(&0u16.to_be_bytes());
    packet.extend_from_slice(&0u16.to_be_bytes());
    packet.extend_from_slice(&0u16.to_be_bytes());
    for label in name.split('.') {
        if label.is_empty() || label.len() > 63 {
            return Err(LookupError::Malformed("a name label is empty or too long"));
        }
        if !label.is_ascii() {
            return Err(LookupError::Malformed("the name is not ASCII"));
        }
        packet.push(label.len() as u8);
        packet.extend_from_slice(label.as_bytes());
    }
    packet.push(0);
    packet.extend_from_slice(&qtype.to_be_bytes());
    packet.extend_from_slice(&CLASS_IN.to_be_bytes());
    Ok(packet)
}

/// Read one answer and check it answers the question that was asked.
fn parse_response(
    message: &[u8],
    query_id: u16,
    query_name: &str,
    query_type: u16,
) -> Lookup<Reply> {
    if message.len() < 12 {
        return Err(LookupError::Malformed("shorter than a DNS header"));
    }
    if read_u16(message, 0)? != query_id {
        return Err(LookupError::Malformed("the transaction id does not match"));
    }
    let flags = read_u16(message, 2)?;
    if flags & 0x8000 == 0 {
        return Err(LookupError::Malformed("not a response"));
    }
    let rcode = (flags & 0x000f) as u8;
    let questions = read_u16(message, 4)? as usize;
    let answers = read_u16(message, 6)? as usize;
    let authority = read_u16(message, 8)? as usize;
    let additional = read_u16(message, 10)? as usize;
    if questions > 1 {
        return Err(LookupError::Malformed("more than one question"));
    }
    if answers + authority + additional > MAX_RECORDS {
        return Err(LookupError::Malformed("too many records"));
    }
    let mut pos = 12;
    for _ in 0..questions {
        let (name, next) = read_name(message, pos)?;
        if read_u16(message, next)? != query_type
            || read_u16(message, next + 2)? != CLASS_IN
            || !name.eq_ignore_ascii_case(query_name)
        {
            return Err(LookupError::Malformed("the answer is for another question"));
        }
        pos = next + 4;
    }
    let mut understood = Vec::new();
    for index in 0..answers + authority + additional {
        let (_, next) = read_name(message, pos)?;
        let rtype = read_u16(message, next)?;
        let rclass = read_u16(message, next + 2)?;
        let _ttl = read_u32(message, next + 4)?;
        let length = read_u16(message, next + 8)? as usize;
        let rdata = next + 10;
        let end = rdata
            .checked_add(length)
            .ok_or(LookupError::Malformed("a record length overflows"))?;
        if end > message.len() {
            return Err(LookupError::Malformed("a record runs past the answer"));
        }
        if index < answers && rclass == CLASS_IN {
            match rtype {
                TYPE_MX => understood.push(parse_mx(message, rdata, end)?),
                TYPE_SRV => understood.push(parse_srv(message, rdata, end)?),
                _ => {}
            }
        }
        pos = end;
    }
    Ok(Reply {
        rcode,
        answers: understood,
    })
}

/// Read a name, following compression pointers that point backwards.
///
/// Returns the name and the offset just past it in the place it was asked for:
/// a pointer ends the name there, even though the bytes it names live earlier.
fn read_name(message: &[u8], start: usize) -> Lookup<(String, usize)> {
    let mut name = String::new();
    let mut pos = start;
    let mut resume = None;
    let mut hops = 0;
    loop {
        let length = *message
            .get(pos)
            .ok_or(LookupError::Malformed("a name runs past the answer"))?;
        match length & 0xc0 {
            0x00 => {
                let length = length as usize;
                if length == 0 {
                    return Ok((name, resume.unwrap_or(pos + 1)));
                }
                let label_end = pos + 1 + length;
                let label = message
                    .get(pos + 1..label_end)
                    .ok_or(LookupError::Malformed("a name label runs past the answer"))?;
                let label = std::str::from_utf8(label)
                    .ok()
                    .filter(|label| label.is_ascii())
                    .ok_or(LookupError::Malformed("a name label is not ASCII"))?;
                if !name.is_empty() {
                    name.push('.');
                }
                name.push_str(&label.to_ascii_lowercase());
                if name.len() > MAX_NAME_BYTES {
                    return Err(LookupError::Malformed("the name is too long"));
                }
                pos = label_end;
            }
            0xc0 => {
                let second = *message
                    .get(pos + 1)
                    .ok_or(LookupError::Malformed("a pointer is cut short"))?;
                let target = (((length & 0x3f) as usize) << 8) | second as usize;
                hops += 1;
                if hops > MAX_POINTER_HOPS {
                    return Err(LookupError::Malformed("a compression pointer loops"));
                }
                if target >= pos {
                    return Err(LookupError::Malformed(
                        "a compression pointer does not point backwards",
                    ));
                }
                resume.get_or_insert(pos + 2);
                pos = target;
            }
            _ => return Err(LookupError::Malformed("an unsupported label type")),
        }
    }
}

/// The preference and host of one MX record; `0 .` (a null MX) has no host.
fn parse_mx(message: &[u8], rdata: usize, end: usize) -> Lookup<Record> {
    if rdata + 2 > end {
        return Err(LookupError::Malformed("an MX record is too short"));
    }
    let preference = read_u16(message, rdata)?;
    let (host, after) = read_name(message, rdata + 2)?;
    if after != end {
        return Err(LookupError::Malformed("an MX record has extra bytes"));
    }
    Ok(Record::Mx { preference, host })
}

/// The priority, weight, port and target of one SRV record.
fn parse_srv(message: &[u8], rdata: usize, end: usize) -> Lookup<Record> {
    if rdata + 6 > end {
        return Err(LookupError::Malformed("an SRV record is too short"));
    }
    let priority = read_u16(message, rdata)?;
    let weight = read_u16(message, rdata + 2)?;
    let port = read_u16(message, rdata + 4)?;
    let (target, after) = read_name(message, rdata + 6)?;
    if after != end {
        return Err(LookupError::Malformed("an SRV record has extra bytes"));
    }
    Ok(Record::Srv {
        priority,
        weight,
        port,
        target,
    })
}

fn read_u16(message: &[u8], at: usize) -> Lookup<u16> {
    let bytes = message
        .get(at..at + 2)
        .ok_or(LookupError::Malformed("a read ran past the answer"))?;
    Ok(u16::from_be_bytes([bytes[0], bytes[1]]))
}

fn read_u32(message: &[u8], at: usize) -> Lookup<u32> {
    let bytes = message
        .get(at..at + 4)
        .ok_or(LookupError::Malformed("a read ran past the answer"))?;
    Ok(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

/// Turn a reply into the MX list setup uses, or the contract's no-servers error.
fn mail_servers(domain: &str, reply: &Reply) -> Result<Vec<Mx>, MailbakError> {
    let no_servers = || MailbakError::NoMailServers {
        domain: domain.to_string(),
    };
    if reply.rcode != 0 {
        return Err(no_servers());
    }
    let mut servers: Vec<Mx> = Vec::new();
    for record in &reply.answers {
        if let Record::Mx { preference, host } = record {
            // RFC 7505: "0 ." says the domain takes no mail at all.
            if host.is_empty() {
                continue;
            }
            let mx = Mx {
                preference: *preference,
                host: host.clone(),
            };
            if !servers.contains(&mx) {
                servers.push(mx);
            }
        }
    }
    servers.sort_by(|a, b| {
        a.preference
            .cmp(&b.preference)
            .then_with(|| a.host.cmp(&b.host))
    });
    if servers.is_empty() {
        return Err(no_servers());
    }
    Ok(servers)
}

/// The SRV answers, ordered the way a client tries them.
fn srvs(reply: &Reply) -> Vec<Srv> {
    let mut servers: Vec<Srv> = Vec::new();
    for record in &reply.answers {
        if let Record::Srv {
            priority,
            weight,
            port,
            target,
        } = record
        {
            // A target of "." says the service does not exist here.
            if target.is_empty() {
                continue;
            }
            let srv = Srv {
                priority: *priority,
                weight: *weight,
                port: *port,
                target: target.clone(),
            };
            if !servers.contains(&srv) {
                servers.push(srv);
            }
        }
    }
    servers.sort_by(|a, b| {
        a.priority
            .cmp(&b.priority)
            .then_with(|| b.weight.cmp(&a.weight))
            .then_with(|| a.target.cmp(&b.target))
    });
    servers
}

/// Send the query over UDP and return the datagram as it arrived.
fn ask_udp(server: &SocketAddr, packet: &[u8], timeout: Duration) -> Lookup<Vec<u8>> {
    let bind = if server.is_ipv4() {
        SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0))
    } else {
        SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0)
    };
    let socket = UdpSocket::bind(bind)?;
    socket.connect(server)?;
    socket.set_read_timeout(Some(timeout))?;
    socket.set_write_timeout(Some(timeout))?;
    socket.send(packet)?;
    let mut buffer = vec![0u8; MAX_UDP_BYTES];
    let length = socket.recv(&mut buffer)?;
    buffer.truncate(length);
    Ok(buffer)
}

/// Ask over TCP with the two-byte length frame, for answers UDP had to cut.
fn ask_tcp(server: &SocketAddr, packet: &[u8], timeout: Duration) -> Lookup<Vec<u8>> {
    let mut stream = TcpStream::connect_timeout(server, timeout)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    let length = u16::try_from(packet.len())
        .map_err(|_| LookupError::Malformed("the query is too long for TCP"))?;
    let mut framed = Vec::with_capacity(packet.len() + 2);
    framed.extend_from_slice(&length.to_be_bytes());
    framed.extend_from_slice(packet);
    stream.write_all(&framed)?;
    let mut length = [0u8; 2];
    stream.read_exact(&mut length)?;
    let length = u16::from_be_bytes(length) as usize;
    if length < 12 {
        return Err(LookupError::Malformed(
            "the TCP answer is shorter than a header",
        ));
    }
    let mut answer = vec![0u8; length];
    stream.read_exact(&mut answer)?;
    Ok(answer)
}

/// The resolvers from `/etc/resolv.conf`, or the public fallback.
fn nameservers() -> Vec<SocketAddr> {
    let mut servers = std::fs::read_to_string("/etc/resolv.conf")
        .map(|text| parse_resolv_conf(&text))
        .unwrap_or_default();
    if servers.is_empty() {
        servers.push(SocketAddr::new(FALLBACK_NAMESERVER, DNS_PORT));
    }
    servers
}

/// The `nameserver` lines in order, deduplicated and capped like glibc.
fn parse_resolv_conf(text: &str) -> Vec<SocketAddr> {
    let mut servers = Vec::new();
    for line in text.lines() {
        let line = line
            .split(['#', ';'])
            .next()
            .unwrap_or_default()
            .trim();
        let mut fields = line.split_whitespace();
        if fields.next() != Some("nameserver") {
            continue;
        }
        let Some(address) = fields.next() else {
            continue;
        };
        let Ok(ip) = address.parse::<IpAddr>() else {
            continue;
        };
        let server = SocketAddr::new(ip, DNS_PORT);
        if !servers.contains(&server) {
            servers.push(server);
        }
        if servers.len() == MAX_NAMESERVERS {
            break;
        }
    }
    servers
}

/// Lower-case a domain, drop a trailing dot, and accept a full address by
/// keeping the part after the last `@`.
fn normalize_domain(input: &str) -> String {
    let trimmed = input.trim();
    let host = trimmed
        .rsplit_once('@')
        .map_or(trimmed, |(_, domain)| domain);
    host.trim().trim_end_matches('.').to_ascii_lowercase()
}

/// A domain this client can put in a query.
///
/// Non-ASCII domains need punycode first; until setup converts them, they are
/// treated like a domain with no mail servers.
fn is_queryable(name: &str) -> bool {
    !name.is_empty() && name.is_ascii() && name.len() <= 253
}

/// The IMAP settings from an autoconfig file, if it has a usable one.
fn parse_autoconfig(xml: &str) -> Option<Autoconfig> {
    let lower = xml.to_ascii_lowercase();
    let mut from = 0;
    while let Some(found) = lower[from..].find("<incomingserver") {
        let open = from + found;
        let after_name = open + "<incomingserver".len();
        let boundary = *lower.as_bytes().get(after_name)?;
        if boundary != b'>' && !boundary.is_ascii_whitespace() {
            from = after_name;
            continue;
        }
        let open_end = after_name + lower[after_name..].find('>')? + 1;
        let close = open_end + lower[open_end..].find("</incomingserver>")?;
        let tag = &lower[open..open_end];
        let body = &xml[open_end..close];
        from = close + "</incomingserver>".len();
        if !tag_attr(tag, "type").is_some_and(|kind| kind.eq_ignore_ascii_case("imap")) {
            continue;
        }
        let Some(host) = element_text(body, "hostname") else {
            continue;
        };
        let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
        if host.is_empty() || !host.is_ascii() {
            continue;
        }
        let socket_type = element_text(body, "socketype").unwrap_or_default();
        let security = match socket_type.trim().to_ascii_lowercase().as_str() {
            // Thunderbird's file, which this follows, defaults to SSL.
            "" | "ssl" | "tls" => Security::Tls,
            "starttls" => Security::StartTls,
            "plain" | "none" => Security::None,
            _ => continue,
        };
        let default_port = match security {
            Security::Tls => 993,
            Security::StartTls | Security::None => 143,
        };
        let port = element_text(body, "port")
            .and_then(|port| port.trim().parse::<u16>().ok())
            .filter(|port| *port > 0)
            .unwrap_or(default_port);
        return Some(Autoconfig {
            host,
            port,
            security,
        });
    }
    None
}

/// The value of an attribute in one opening tag, lower-cased by the caller.
fn tag_attr<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let bytes = tag.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        // The tag name itself counts as a key with no value; skipping to the
        // next letter after it lands on the first real attribute.
        while i < bytes.len() && !bytes[i].is_ascii_alphabetic() {
            i += 1;
        }
        let key_start = i;
        while i < bytes.len()
            && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-' || bytes[i] == b':')
        {
            i += 1;
        }
        let key = &tag[key_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            return None;
        }
        let value_start;
        let value_end;
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            let quote = bytes[i];
            value_start = i + 1;
            let mut end = value_start;
            while end < bytes.len() && bytes[end] != quote {
                end += 1;
            }
            value_end = end;
            i = (end + 1).min(bytes.len());
        } else {
            value_start = i;
            let mut end = i;
            while end < bytes.len() && !bytes[end].is_ascii_whitespace() && bytes[end] != b'>' {
                end += 1;
            }
            value_end = end;
            i = end;
        }
        if key.eq_ignore_ascii_case(name) {
            return Some(&tag[value_start..value_end]);
        }
    }
    None
}

/// The text between `<name>` and `</name>` in an element body, entities decoded.
fn element_text(body: &str, name: &str) -> Option<String> {
    let lower = body.to_ascii_lowercase();
    let open = format!("<{name}");
    let start = lower.find(open.as_str())?;
    let after_name = start + open.len();
    let boundary = *lower.as_bytes().get(after_name)?;
    if boundary != b'>' && !boundary.is_ascii_whitespace() {
        return None;
    }
    let open_end = after_name + lower[after_name..].find('>')? + 1;
    let close = format!("</{name}>");
    let end = open_end + lower[open_end..].find(close.as_str())?;
    let text = body[open_end..end].trim();
    let text = text
        .strip_prefix("<![CDATA[")
        .and_then(|inner| inner.strip_suffix("]]>"))
        .unwrap_or(text)
        .trim();
    Some(decode_entities(text))
}

/// The five XML entities and numeric references, so a host name survives.
fn decode_entities(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        let Some(end) = after.find(';').filter(|end| *end <= 10) else {
            out.push('&');
            rest = after;
            continue;
        };
        let entity = &after[..end];
        let decoded = if let Some(hex) = entity
            .strip_prefix("#x")
            .or_else(|| entity.strip_prefix("#X"))
        {
            u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
        } else if let Some(decimal) = entity.strip_prefix('#') {
            decimal.parse::<u32>().ok().and_then(char::from_u32)
        } else {
            match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ => None,
            }
        };
        match decoded {
            Some(character) => out.push(character),
            None => {
                out.push('&');
                out.push_str(entity);
                out.push(';');
            }
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Decode the hex a captured answer is written as.
    fn hex(text: &str) -> Vec<u8> {
        let digits: String = text.chars().filter(|c| !c.is_whitespace()).collect();
        assert_eq!(digits.len() % 2, 0, "odd number of hex digits");
        digits
            .as_bytes()
            .chunks(2)
            .map(|pair| {
                let pair = std::str::from_utf8(pair).expect("hex digits");
                u8::from_str_radix(pair, 16).expect("hex digits")
            })
            .collect()
    }

    /// A captured `chenfamily.example MX` answer: three records, the second
    /// name compressed with a pointer to "messagingengine" in the first.
    const MX_ANSWER: &str = "
        1a2b 8180 0001 0003 0000 0000
        0a 6368656e66616d696c79 07 6578616d706c65 00 000f 0001
        c00c 000f 0001 00000e10 0020
        000a 08 696e312d736d7470 0f 6d6573736167696e67656e67696e65 03 636f6d 00
        c00c 000f 0001 00000e10 000d
        0014 08 696e322d736d7470 c03b
        c00c 000f 0001 00000e10 0013
        001e 03 616c74 07 6578616d706c65 03 6e6574 00
    ";

    /// A captured `_imaps._tcp.example.com SRV` answer with two services.
    const SRV_ANSWER: &str = "
        3344 8180 0001 0002 0000 0000
        06 5f696d617073 04 5f746370 07 6578616d706c65 03 636f6d 00 0021 0001
        c00c 0021 0001 00000e10 0018
        000a 0005 03e1 04 6d61696c 07 6578616d706c65 03 636f6d 00
        c00c 0021 0001 00000e10 0018
        0014 0000 03e1 04 616c7432 07 6578616d706c65 03 636f6d 00
    ";

    #[test]
    fn a_captured_mx_answer_is_read_in_preference_order() {
        let reply = parse_response(&hex(MX_ANSWER), 0x1a2b, "chenfamily.example", TYPE_MX)
            .expect("the captured answer parses");
        assert_eq!(reply.rcode, 0);
        assert_eq!(
            mail_servers("chenfamily.example", &reply).expect("mail servers"),
            vec![
                Mx {
                    preference: 10,
                    host: "in1-smtp.messagingengine.com".into(),
                },
                Mx {
                    preference: 20,
                    host: "in2-smtp.messagingengine.com".into(),
                },
                Mx {
                    preference: 30,
                    host: "alt.example.net".into(),
                },
            ]
        );
    }

    #[test]
    fn a_captured_srv_answer_lists_services_in_priority_order() {
        let reply = parse_response(
            &hex(SRV_ANSWER),
            0x3344,
            "_imaps._tcp.example.com",
            TYPE_SRV,
        )
        .expect("the captured answer parses");
        assert_eq!(
            srvs(&reply),
            vec![
                Srv {
                    priority: 10,
                    weight: 5,
                    port: 993,
                    target: "mail.example.com".into(),
                },
                Srv {
                    priority: 20,
                    weight: 0,
                    port: 993,
                    target: "alt2.example.com".into(),
                },
            ]
        );
    }

    #[test]
    fn a_null_mx_means_the_domain_takes_no_mail() {
        let answer = "
            2b1a 8180 0001 0001 0000 0000
            03 666f6f 07 6578616d706c65 00 000f 0001
            c00c 000f 0001 00000e10 0003 0000 00
        ";
        let reply = parse_response(&hex(answer), 0x2b1a, "foo.example", TYPE_MX)
            .expect("the captured answer parses");
        assert_eq!(
            mail_servers("foo.example", &reply),
            Err(MailbakError::NoMailServers {
                domain: "foo.example".into(),
            })
        );
    }

    #[test]
    fn nxdomain_and_no_answers_mean_no_mail_servers() {
        let answer = "
            2b1a 8183 0001 0000 0000 0000
            03 666f6f 07 6578616d706c65 00 000f 0001
        ";
        let reply = parse_response(&hex(answer), 0x2b1a, "foo.example", TYPE_MX)
            .expect("the captured answer parses");
        assert!(matches!(
            mail_servers("foo.example", &reply),
            Err(MailbakError::NoMailServers { .. })
        ));
    }

    #[test]
    fn an_answer_that_does_not_match_the_question_is_refused() {
        let bytes = hex(MX_ANSWER);
        assert!(parse_response(&bytes, 0x9999, "chenfamily.example", TYPE_MX).is_err());
        assert!(parse_response(&bytes, 0x1a2b, "other.example", TYPE_MX).is_err());
        assert!(parse_response(&bytes, 0x1a2b, "chenfamily.example", TYPE_SRV).is_err());
        let mut not_a_response = bytes;
        not_a_response[2] = 0x01;
        assert!(parse_response(&not_a_response, 0x1a2b, "chenfamily.example", TYPE_MX).is_err());
    }

    #[test]
    fn a_compression_pointer_loop_is_rejected() {
        // A pointer at offset 0 that points back at itself.
        assert!(read_name(&hex("c000"), 0).is_err());
    }

    #[test]
    fn a_long_pointer_chain_stops_at_the_hop_cap() {
        // "a" at offset 12, then seventeen pointers, each naming the one before,
        // so following the last one is seventeen hops.
        let mut message = vec![0u8; 15 + 17 * 2];
        message[12] = 1;
        message[13] = b'a';
        message[14] = 0;
        for index in 0..17 {
            let target = if index == 0 { 12 } else { 15 + (index - 1) * 2 };
            let at = 15 + index * 2;
            let pointer = 0xc000 | target as u16;
            message[at..at + 2].copy_from_slice(&pointer.to_be_bytes());
        }
        assert_eq!(
            read_name(&message, 15 + 15 * 2)
                .expect("sixteen hops are fine")
                .0,
            "a"
        );
        assert!(read_name(&message, 15 + 16 * 2).is_err());
    }

    #[test]
    fn build_query_writes_one_question_with_recursion_desired() {
        assert_eq!(
            build_query(0x1234, "example.com", TYPE_MX).expect("the query builds"),
            hex("1234 0100 0001 0000 0000 0000 07 6578616d706c65 03 636f6d 00 000f 0001")
        );
    }

    #[test]
    fn build_query_refuses_names_it_cannot_put_on_the_wire() {
        assert!(build_query(1, "", TYPE_MX).is_err());
        assert!(build_query(1, "a..b", TYPE_MX).is_err());
        assert!(build_query(1, &format!("{}.com", "a".repeat(64)), TYPE_MX).is_err());
        assert!(build_query(1, "bücher.example", TYPE_MX).is_err());
    }

    #[test]
    fn names_are_lower_cased_and_a_trailing_dot_is_dropped() {
        assert_eq!(
            normalize_domain(" Maria@ChenFamily.Example. "),
            "chenfamily.example"
        );
        assert_eq!(
            normalize_domain("IMAP.ChenFamily.Example."),
            "imap.chenfamily.example"
        );
        assert_eq!(normalize_domain(""), "");
    }

    #[test]
    fn resolv_conf_nameservers_are_read_in_order() {
        let text = "\
# the router, then the provider's resolver
nameserver 192.168.1.1
nameserver 2001:db8::53 ; written by hand
nameserver not-an-address
nameserver 192.168.1.1
options edns0
nameserver 9.9.9.9
nameserver 8.8.8.8
";
        assert_eq!(
            parse_resolv_conf(text),
            vec![
                SocketAddr::from(([192, 168, 1, 1], 53)),
                SocketAddr::new("2001:db8::53".parse().expect("an address"), 53),
                SocketAddr::from(([9, 9, 9, 9], 53)),
            ]
        );
        assert!(parse_resolv_conf("").is_empty());
    }

    #[test]
    fn an_autoconfig_file_with_an_imap_server_is_used() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="chenfamily.example">
    <domain>chenfamily.example</domain>
    <outgoingServer type="smtp">
      <hostname>smtp.example.com</hostname>
      <port>465</port>
      <socketType>SSL</socketType>
    </outgoingServer>
    <incomingServer type="pop3">
      <hostname>pop.example.com</hostname>
      <port>995</port>
      <socketType>SSL</socketType>
    </incomingServer>
    <incomingServer type="imap">
      <hostname>IMAP.Example.COM.</hostname>
      <port>993</port>
      <socketType>SSL</socketType>
    </incomingServer>
  </emailProvider>
</clientConfig>"#;
        assert_eq!(
            parse_autoconfig(xml),
            Some(Autoconfig {
                host: "imap.example.com".into(),
                port: 993,
                security: Security::Tls,
            })
        );
    }

    #[test]
    fn an_autoconfig_file_with_starttls_defaults_to_port_143() {
        let xml = r#"
<incomingServer type="imap">
  <hostname>mail.example.com</hostname>
  <socketType>STARTTLS</socketType>
</incomingServer>"#;
        assert_eq!(
            parse_autoconfig(xml),
            Some(Autoconfig {
                host: "mail.example.com".into(),
                port: 143,
                security: Security::StartTls,
            })
        );
    }

    #[test]
    fn an_autoconfig_file_without_an_imap_server_is_refused() {
        let xml = r#"
<incomingServer type="pop3">
  <hostname>pop.example.com</hostname>
  <socketType>SSL</socketType>
</incomingServer>
<incomingServer type="imap">
  <socketType>SSL</socketType>
</incomingServer>
<incomingServer type="imap">
  <hostname>mail.example.com</hostname>
  <socketType>SMTPS</socketType>
</incomingServer>"#;
        assert_eq!(parse_autoconfig(xml), None);
    }

    #[test]
    fn tag_attributes_take_both_quote_styles_and_spacing() {
        assert_eq!(
            tag_attr("<incomingserver type='imap'>", "type"),
            Some("imap")
        );
        assert_eq!(
            tag_attr("<incomingserver  type = \"imap\" >", "type"),
            Some("imap")
        );
        assert_eq!(tag_attr("<incomingserver type=\"imap\">", "port"), None);
    }

    #[test]
    fn xml_entities_are_decoded() {
        assert_eq!(decode_entities("mail&amp;example.com"), "mail&example.com");
        assert_eq!(decode_entities("&lt;host&gt;"), "<host>");
        assert_eq!(decode_entities("&#65;&#x42;"), "AB");
        assert_eq!(decode_entities("cost &amp; more"), "cost & more");
        assert_eq!(decode_entities("a bare & stays"), "a bare & stays");
    }

    #[test]
    fn security_spells_itself_the_way_the_api_sends_it() {
        assert_eq!(Security::Tls.as_str(), "tls");
        assert_eq!(Security::StartTls.as_str(), "starttls");
        assert_eq!(Security::None.as_str(), "none");
    }
}

//! Tear host test for luna-feed: signed feed verification rules (signature,
//! format, unit, channel, replay, chain, part, version) and download size/SHA
//! rules through `download_with` with a fake URL opener.
//!
//! Signing SLH-DSA in an unoptimised debug build takes about ten seconds per
//! signature, so the signed feed cases are embedded in `feed_fixtures.json`,
//! generated deterministically with `luna_feed::sign::TestSigner` from seed
//! `luna-tear-core-feed` (and `luna-tear-core-feed-other` for the untrusted
//! key). The host still runs the real `check` and `download_with` code.

use std::collections::BTreeMap;
use std::fs;
use std::io::{Cursor, Read};
use std::path::PathBuf;
use std::sync::OnceLock;

use luna_feed::{
    Feed, FeedError, Part, Request, Verified, check, download_with, hex_lower, parse_version,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tear_host::{Choice, Failure, Host, HostCtx, Hosts, Sent, Test, TestInfo, World, g};

const UNIT: &str = "luna";
const CHANNEL: &str = "stable";
const PART_NAME: &str = "linux-x86_64";
const OS: &str = "linux";
const ARCH: &str = "x86_64";
const INSTALLED: &str = "1.0.0";
const PAYLOAD: &[u8] = b"hello world";
const BAD_VERSIONS: &[&str] = &["v1.2.3", "1.02.3", "1.2.3.4", " 1.2.3"];

#[derive(Clone, Debug, Deserialize)]
struct SignedFixture {
    bytes: String,
    sig: String,
}

impl SignedFixture {
    fn bytes(&self) -> &[u8] {
        self.bytes.as_bytes()
    }

    fn sig(&self) -> &[u8] {
        self.sig.as_bytes()
    }
}

#[derive(Debug, Deserialize)]
struct Fixtures {
    keys: Vec<String>,
    chain: Vec<SignedFixture>,
    cases: BTreeMap<String, Value>,
}

fn fixtures() -> &'static Fixtures {
    static FIXTURES: OnceLock<Fixtures> = OnceLock::new();
    FIXTURES.get_or_init(|| {
        serde_json::from_str(include_str!("feed_fixtures.json")).expect("feed fixtures parse")
    })
}

fn case_fixture(name: &str) -> SignedFixture {
    let value = fixtures()
        .cases
        .get(name)
        .unwrap_or_else(|| panic!("missing fixture case {name}"));
    serde_json::from_value(value.clone()).expect("case fixture parses")
}

fn case_list(name: &str) -> Vec<SignedFixture> {
    let value = fixtures()
        .cases
        .get(name)
        .unwrap_or_else(|| panic!("missing fixture case {name}"));
    serde_json::from_value(value.clone()).expect("case list parses")
}

fn bad_version_fixture(version: &str) -> SignedFixture {
    let value = fixtures()
        .cases
        .get("bad_version")
        .and_then(|map| map.get(version))
        .unwrap_or_else(|| panic!("missing bad version fixture {version:?}"));
    serde_json::from_value(value.clone()).expect("bad version fixture parses")
}

fn payload_sha() -> String {
    hex_lower(&Sha256::digest(PAYLOAD))
}

fn digest_of(bytes: &[u8]) -> String {
    hex_lower(&Sha256::digest(bytes))
}

fn base_digest() -> String {
    digest_of(fixtures().chain[0].bytes())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum FeedAction {
    AcceptNext,
    TamperSignature,
    TamperFeedBytes,
    WrongUnit,
    WrongChannel,
    ReplayOld,
    BadPrev,
    BadChainDigest,
    MalformedJson,
    UnknownFormat { format: u64 },
    MissingPart,
    WrongOs,
    WrongArch,
    BadVersion { version: String },
    BadPublished,
    ZeroSeq,
    UntrustedKey,
    Download { case: String },
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
struct DownloadReply {
    case: String,
    ok: bool,
    reason: Option<String>,
    dest_exists: bool,
    dest_len: Option<u64>,
    content_ok: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
struct FeedReply {
    accepted: bool,
    reason: Option<String>,
    newer: Option<bool>,
    older: Option<bool>,
    seq: Option<u64>,
    digest: Option<String>,
    version: Option<String>,
    download: Option<DownloadReply>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct FeedSnap {
    latest_seq: u64,
    latest_digest: String,
    latest_version: String,
    accepted_count: u64,
    last_reason: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FeedState {
    latest_seq: u64,
    latest_digest: String,
    latest_version: String,
    accepted_count: u64,
    last_reason: Option<String>,
}

#[derive(Clone)]
struct ChainEntry {
    bytes: Vec<u8>,
    sig: Vec<u8>,
}

impl ChainEntry {
    fn from_fixture(fixture: &SignedFixture) -> Self {
        Self {
            bytes: fixture.bytes().to_vec(),
            sig: fixture.sig().to_vec(),
        }
    }
}

#[derive(Clone)]
struct Accepted {
    seq: u64,
    digest: String,
    version: String,
    published: String,
    bytes: Vec<u8>,
}

struct FeedApp {
    dir: tempfile::TempDir,
    keys: Vec<String>,
    chain: Vec<ChainEntry>,
    accepted: Option<Accepted>,
    history: Vec<Accepted>,
    accepted_count: u64,
    last_reply: Option<FeedReply>,
    download_counter: u64,
}

impl FeedApp {
    fn open() -> Result<Self, Failure> {
        let dir = tempfile::tempdir()
            .map_err(|e| Failure::assert("open", format!("tempdir failed: {e}")))?;
        let fixtures = fixtures();
        let chain: Vec<ChainEntry> = fixtures
            .chain
            .iter()
            .map(ChainEntry::from_fixture)
            .collect();
        if chain.is_empty() {
            return Err(Failure::assert("open-base-feed", "fixture chain is empty"));
        }
        let base = &chain[0];
        let req = Request {
            unit: UNIT,
            channel: CHANNEL,
            part: PART_NAME,
            os: OS,
            arch: ARCH,
            installed_version: INSTALLED,
            newest_published_seen: "",
            newest_seq_seen: 0,
            newest_digest_seen: "",
        };
        let verified = check(&base.bytes, &base.sig, &fixtures.keys, &req)
            .map_err(|e| Failure::assert("open-base-feed", format!("base feed rejected: {e}")))?;
        let accepted = Accepted {
            seq: verified.feed.seq,
            digest: verified.digest.clone(),
            version: verified.feed.version.clone(),
            published: verified.feed.published.clone(),
            bytes: base.bytes.clone(),
        };
        let mut app = Self {
            dir,
            keys: fixtures.keys.clone(),
            chain,
            accepted: None,
            history: Vec::new(),
            accepted_count: 0,
            last_reply: None,
            download_counter: 0,
        };
        app.accepted = Some(accepted.clone());
        app.history.push(accepted);
        app.accepted_count = 1;
        Ok(app)
    }

    fn check_bytes(&self, bytes: &[u8], sig: &[u8]) -> Result<Verified, FeedError> {
        let accepted = self.accepted.as_ref().expect("base feed accepted");
        let req = Request {
            unit: UNIT,
            channel: CHANNEL,
            part: PART_NAME,
            os: OS,
            arch: ARCH,
            installed_version: INSTALLED,
            newest_published_seen: &accepted.published,
            newest_seq_seen: accepted.seq,
            newest_digest_seen: &accepted.digest,
        };
        check(bytes, sig, &self.keys, &req)
    }

    fn reject(&mut self, err: FeedError) -> FeedReply {
        let reply = FeedReply {
            accepted: false,
            reason: Some(err.reason().to_owned()),
            ..FeedReply::default()
        };
        self.last_reply = Some(reply.clone());
        reply
    }

    fn accept(&mut self, verified: Verified, bytes: Vec<u8>) -> FeedReply {
        let accepted = Accepted {
            seq: verified.feed.seq,
            digest: verified.digest.clone(),
            version: verified.feed.version.clone(),
            published: verified.feed.published.clone(),
            bytes,
        };
        self.history.push(accepted.clone());
        self.accepted = Some(accepted);
        self.accepted_count += 1;
        let reply = FeedReply {
            accepted: true,
            reason: None,
            newer: Some(verified.newer),
            older: Some(verified.older),
            seq: Some(verified.feed.seq),
            digest: Some(verified.digest),
            version: Some(verified.feed.version),
            download: None,
        };
        self.last_reply = Some(reply.clone());
        reply
    }

    fn finish_check(&mut self, result: Result<Verified, FeedError>, bytes: Vec<u8>) -> FeedReply {
        match result {
            Ok(verified) => self.accept(verified, bytes),
            Err(err) => self.reject(err),
        }
    }

    fn check_fixture(&mut self, fixture: &SignedFixture) -> FeedReply {
        let bytes = fixture.bytes().to_vec();
        let result = self.check_bytes(&bytes, fixture.sig());
        self.finish_check(result, bytes)
    }

    fn current_index(&self) -> usize {
        let seq = self.accepted.as_ref().expect("base feed accepted").seq;
        let idx = (seq as usize).saturating_sub(1);
        idx.min(self.chain.len().saturating_sub(1))
    }

    fn act(&mut self, action: FeedAction) -> FeedReply {
        match action {
            FeedAction::AcceptNext => {
                let seq = self.accepted.as_ref().expect("base feed accepted").seq;
                let Some(next) = self.chain.get(seq as usize).cloned() else {
                    return self.reject(FeedError::Replayed);
                };
                let result = self.check_bytes(&next.bytes, &next.sig);
                self.finish_check(result, next.bytes)
            }
            FeedAction::TamperSignature => {
                let chain = &fixtures().chain;
                let bytes = chain[0].bytes().to_vec();
                let wrong_sig = chain[1].sig();
                let result = self.check_bytes(&bytes, wrong_sig);
                self.finish_check(result, bytes)
            }
            FeedAction::TamperFeedBytes => {
                let chain = &fixtures().chain;
                let mut bytes = chain[0].bytes().to_vec();
                let sig = chain[0].sig().to_vec();
                bytes.push(b' ');
                let result = self.check_bytes(&bytes, &sig);
                self.finish_check(result, bytes)
            }
            FeedAction::WrongUnit => self.check_fixture(&case_fixture("wrong_unit")),
            FeedAction::WrongChannel => self.check_fixture(&case_fixture("wrong_channel")),
            FeedAction::ReplayOld => self.check_fixture(&case_fixture("replay_old")),
            FeedAction::BadPrev => {
                let idx = self.current_index();
                let list = case_list("bad_prev");
                self.check_fixture(&list[idx])
            }
            FeedAction::BadChainDigest => {
                let idx = self.current_index();
                let list = case_list("bad_digest");
                self.check_fixture(&list[idx])
            }
            FeedAction::MalformedJson => self.check_fixture(&case_fixture("malformed_json")),
            FeedAction::UnknownFormat { format } => {
                if format != 2 {
                    return self.reject(FeedError::Malformed("unsupported fixture format".into()));
                }
                self.check_fixture(&case_fixture("unknown_format"))
            }
            FeedAction::MissingPart => self.check_fixture(&case_fixture("missing_part")),
            FeedAction::WrongOs => self.check_fixture(&case_fixture("wrong_os")),
            FeedAction::WrongArch => self.check_fixture(&case_fixture("wrong_arch")),
            FeedAction::BadVersion { version } => {
                self.check_fixture(&bad_version_fixture(&version))
            }
            FeedAction::BadPublished => self.check_fixture(&case_fixture("bad_published")),
            FeedAction::ZeroSeq => self.check_fixture(&case_fixture("zero_seq")),
            FeedAction::UntrustedKey => self.check_fixture(&case_fixture("untrusted")),
            FeedAction::Download { case } => {
                let download = self.run_download(&case);
                let reply = FeedReply {
                    accepted: false,
                    reason: download.reason.clone(),
                    download: Some(download),
                    ..FeedReply::default()
                };
                self.last_reply = Some(reply.clone());
                reply
            }
        }
    }

    fn run_download(&mut self, case: &str) -> DownloadReply {
        let content = PAYLOAD.to_vec();
        let part = Part {
            name: "download".to_owned(),
            os: "any".to_owned(),
            arch: "any".to_owned(),
            file: "payload.bin".to_owned(),
            size: content.len() as u64,
            sha256: payload_sha(),
            urls: match case {
                "good" => vec!["u1".to_owned()],
                "second_good" => vec!["u1".to_owned(), "u2".to_owned()],
                "short" | "long" | "bad_sha" => vec!["u1".to_owned()],
                "all_fail" => vec!["u1".to_owned(), "u2".to_owned()],
                "no_urls" => Vec::new(),
                _ => vec!["u1".to_owned()],
            },
        };
        let dest: PathBuf = self
            .dir
            .path()
            .join(format!("download-{}-{}.bin", case, self.download_counter));
        self.download_counter += 1;
        let case_owned = case.to_owned();
        let content_for_open = content.clone();
        let result = download_with(&part, &dest, move |url| {
            let ok = |bytes: Vec<u8>| -> std::io::Result<Box<dyn Read>> {
                Ok(Box::new(Cursor::new(bytes)))
            };
            let fail = || -> std::io::Result<Box<dyn Read>> {
                Err(std::io::Error::new(std::io::ErrorKind::NotFound, "missing"))
            };
            match case_owned.as_str() {
                "good" => {
                    if url == "u1" {
                        ok(content_for_open.clone())
                    } else {
                        fail()
                    }
                }
                "second_good" => {
                    if url == "u2" {
                        ok(content_for_open.clone())
                    } else {
                        fail()
                    }
                }
                "short" => ok(content_for_open[..5].to_vec()),
                "long" => {
                    let mut long = content_for_open.clone();
                    long.extend_from_slice(b"extra");
                    ok(long)
                }
                "bad_sha" => {
                    let mut bad = content_for_open.clone();
                    bad[0] ^= 0xff;
                    ok(bad)
                }
                _ => fail(),
            }
        });
        let dest_exists = dest.exists();
        let dest_len = fs::metadata(&dest).ok().map(|m| m.len());
        let content_ok = fs::read(&dest).ok().map(|bytes| bytes == content);
        match result {
            Ok(()) => DownloadReply {
                case: case.to_owned(),
                ok: true,
                reason: None,
                dest_exists,
                dest_len,
                content_ok,
            },
            Err(err) => DownloadReply {
                case: case.to_owned(),
                ok: false,
                reason: Some(err.reason().to_owned()),
                dest_exists,
                dest_len,
                content_ok,
            },
        }
    }

    fn snap(&self) -> FeedSnap {
        let accepted = self.accepted.as_ref().expect("base feed accepted");
        FeedSnap {
            latest_seq: accepted.seq,
            latest_digest: accepted.digest.clone(),
            latest_version: accepted.version.clone(),
            accepted_count: self.accepted_count,
            last_reason: self
                .last_reply
                .as_ref()
                .and_then(|reply| reply.reason.clone()),
        }
    }
}

struct FeedHost;

impl Host for FeedHost {
    type App = FeedApp;
    type Action = FeedAction;
    type Reply = FeedReply;
    type Snap = FeedSnap;

    fn open(&self, _ctx: &HostCtx) -> Result<Self::App, Failure> {
        FeedApp::open()
    }

    fn act(
        &self,
        app: &mut Self::App,
        action: Self::Action,
        _ctx: &HostCtx,
    ) -> Result<Self::Reply, Failure> {
        Ok(app.act(action))
    }

    fn observe(&self, app: &Self::App, _ctx: &HostCtx) -> Option<Self::Snap> {
        Some(app.snap())
    }
}

fn expected_reason(action: &FeedAction) -> Option<&'static str> {
    match action {
        FeedAction::AcceptNext | FeedAction::Download { .. } => None,
        FeedAction::TamperSignature | FeedAction::TamperFeedBytes | FeedAction::UntrustedKey => {
            Some("bad-signature")
        }
        FeedAction::WrongUnit => Some("wrong-unit"),
        FeedAction::WrongChannel => Some("wrong-channel"),
        FeedAction::ReplayOld => Some("replayed"),
        FeedAction::BadPrev | FeedAction::BadChainDigest => Some("bad-chain"),
        FeedAction::MalformedJson | FeedAction::BadPublished | FeedAction::ZeroSeq => {
            Some("malformed")
        }
        FeedAction::UnknownFormat { .. } => Some("unknown-format"),
        FeedAction::MissingPart | FeedAction::WrongOs | FeedAction::WrongArch => {
            Some("missing-part")
        }
        FeedAction::BadVersion { .. } => Some("bad-version"),
    }
}

pub struct FeedTest;

impl Test for FeedTest {
    type State = FeedState;
    type Action = FeedAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "feed-verify".to_owned(),
            description: Some(
                "signed feed chains accept only valid next feeds; download size/SHA rules"
                    .to_owned(),
            ),
            max_steps: Some(12),
            bug: None,
            services: None,
            hosts: vec!["feed".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("feed", FeedHost)
    }

    fn state(&self) -> FeedState {
        FeedState {
            latest_seq: 1,
            latest_digest: base_digest(),
            latest_version: "1.0.0".to_owned(),
            accepted_count: 1,
            last_reason: None,
        }
    }

    fn choices(&self, w: &World<'_, FeedState>) -> Vec<Choice<FeedAction>> {
        let app = w.app::<FeedApp>("feed");
        let mut out = Vec::new();
        if app
            .accepted
            .as_ref()
            .is_some_and(|accepted| accepted.seq < app.chain.len() as u64)
        {
            out.push(Choice::exact(FeedAction::AcceptNext).weight(2));
        }
        out.extend([
            Choice::exact(FeedAction::TamperSignature),
            Choice::exact(FeedAction::TamperFeedBytes),
            Choice::exact(FeedAction::WrongUnit),
            Choice::exact(FeedAction::WrongChannel),
            Choice::exact(FeedAction::ReplayOld),
            Choice::exact(FeedAction::BadPrev),
            Choice::exact(FeedAction::BadChainDigest),
            Choice::exact(FeedAction::MalformedJson),
            Choice::exact(FeedAction::UnknownFormat { format: 2 }),
            Choice::exact(FeedAction::MissingPart),
            Choice::exact(FeedAction::WrongOs),
            Choice::exact(FeedAction::WrongArch),
            Choice::generated(
                "bad-version",
                g::object([
                    ("op", g::constant("bad_version")),
                    ("version", g::element(BAD_VERSIONS.iter().copied())),
                ]),
            ),
            Choice::exact(FeedAction::BadPublished),
            Choice::exact(FeedAction::ZeroSeq),
            Choice::exact(FeedAction::UntrustedKey),
            Choice::generated(
                "download",
                g::object([
                    ("op", g::constant("download")),
                    (
                        "case",
                        g::element([
                            "good",
                            "second_good",
                            "short",
                            "long",
                            "bad_sha",
                            "all_fail",
                            "no_urls",
                        ]),
                    ),
                ]),
            ),
        ]);
        out
    }

    fn act(&self, w: &mut World<'_, FeedState>, action: FeedAction) -> Result<(), Failure> {
        w.send("feed", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, FeedState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let action = sent.decode::<FeedAction>()?;
        let reply: FeedReply = serde_json::from_value(reply)
            .map_err(|e| Failure::assert("reply", format!("invalid feed reply: {e}")))?;
        if let FeedAction::Download { case } = &action {
            validate_download(&reply, case)?;
            w.state.last_reason = reply.reason.clone();
            return Ok(());
        }
        if matches!(action, FeedAction::AcceptNext) {
            if !reply.accepted {
                return Err(Failure::assert(
                    "accept-next-accepted",
                    format!("valid next feed was rejected: {:?}", reply.reason),
                ));
            }
            if reply.reason.is_some() {
                return Err(Failure::assert(
                    "accept-next-no-reason",
                    format!("accepted feed carried reason {:?}", reply.reason),
                ));
            }
            let version = reply.version.clone().ok_or_else(|| {
                Failure::assert("feed-version-present", "accepted feed had no version")
            })?;
            let parsed = parse_version(&version).map_err(|e| {
                Failure::assert(
                    "feed-version-valid",
                    format!("accepted version {version:?} is invalid: {e}"),
                )
            })?;
            let installed = parse_version(INSTALLED).expect("installed version parses");
            let expected_newer = parsed > installed;
            let expected_older = parsed < installed;
            if reply.newer != Some(expected_newer) || reply.older != Some(expected_older) {
                return Err(Failure::assert(
                    "feed-version-flags",
                    format!(
                        "version {version}: newer={:?} older={:?}, expected {expected_newer}/{expected_older}",
                        reply.newer, reply.older
                    ),
                ));
            }
            if reply.seq != Some(w.state.latest_seq + 1) {
                return Err(Failure::assert(
                    "feed-seq-increments",
                    format!(
                        "accepted seq {:?}, expected {}",
                        reply.seq,
                        w.state.latest_seq + 1
                    ),
                ));
            }
            let digest = reply.digest.clone().ok_or_else(|| {
                Failure::assert("feed-digest-present", "accepted feed had no digest")
            })?;
            if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(Failure::assert(
                    "feed-digest-shape",
                    format!("accepted digest is not 64 hex chars: {digest:?}"),
                ));
            }
            if digest == w.state.latest_digest {
                return Err(Failure::assert(
                    "feed-digest-changes",
                    "accepted feed digest did not change",
                ));
            }
            w.state.latest_seq += 1;
            w.state.latest_digest = digest;
            w.state.latest_version = version;
            w.state.accepted_count += 1;
            w.state.last_reason = None;
            return Ok(());
        }
        let expected = expected_reason(&action).expect("mutation action has a reason");
        if reply.accepted {
            return Err(Failure::assert(
                "mutation-rejected",
                format!("{action:?} was accepted but must be rejected"),
            ));
        }
        if reply.reason.as_deref() != Some(expected) {
            return Err(Failure::assert(
                "mutation-reason",
                format!(
                    "{action:?} rejected with {:?}, expected {expected:?}",
                    reply.reason
                ),
            ));
        }
        if reply.seq.is_some() || reply.digest.is_some() || reply.version.is_some() {
            return Err(Failure::assert(
                "rejected-no-state",
                format!("rejected feed returned accepted fields: {reply:?}"),
            ));
        }
        w.state.last_reason = Some(expected.to_owned());
        Ok(())
    }

    fn check(&self, w: &World<'_, FeedState>) -> Result<(), Failure> {
        let app = w.app::<FeedApp>("feed");
        let snap: FeedSnap = w
            .snapshot("feed")
            .ok_or_else(|| Failure::assert("snapshot", "missing feed snapshot"))
            .and_then(|value| {
                serde_json::from_value(value.clone())
                    .map_err(|e| Failure::assert("snapshot", format!("bad snapshot: {e}")))
            })?;
        if snap.latest_seq != w.state.latest_seq {
            return Err(Failure::mismatch(
                "feed-latest-seq",
                &w.state.latest_seq,
                &snap.latest_seq,
            ));
        }
        if snap.latest_digest != w.state.latest_digest {
            return Err(Failure::mismatch(
                "feed-latest-digest",
                &w.state.latest_digest,
                &snap.latest_digest,
            ));
        }
        if snap.latest_version != w.state.latest_version {
            return Err(Failure::mismatch(
                "feed-latest-version",
                &w.state.latest_version,
                &snap.latest_version,
            ));
        }
        if snap.accepted_count != w.state.accepted_count {
            return Err(Failure::mismatch(
                "feed-accepted-count",
                &w.state.accepted_count,
                &snap.accepted_count,
            ));
        }
        if snap.last_reason != w.state.last_reason {
            return Err(Failure::mismatch(
                "feed-last-reason",
                &w.state.last_reason,
                &snap.last_reason,
            ));
        }
        if snap.latest_seq == 0 {
            return Err(Failure::assert(
                "feed-seq-positive",
                "latest accepted seq is zero",
            ));
        }
        if snap.latest_digest.len() != 64
            || !snap.latest_digest.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(Failure::assert(
                "feed-digest-shape",
                format!(
                    "latest digest is not 64 hex chars: {:?}",
                    snap.latest_digest
                ),
            ));
        }
        if parse_version(&snap.latest_version).is_err() {
            return Err(Failure::assert(
                "feed-version-valid",
                format!(
                    "latest version {:?} is not strict semver",
                    snap.latest_version
                ),
            ));
        }
        validate_history(&app.history)?;
        Ok(())
    }
}

fn validate_download(reply: &FeedReply, case: &str) -> Result<(), Failure> {
    let download = reply.download.as_ref().ok_or_else(|| {
        Failure::assert("download-reply", "download action had no download reply")
    })?;
    if download.case != case {
        return Err(Failure::mismatch("download-case", case, &download.case));
    }
    let success = matches!(case, "good" | "second_good");
    if success {
        if !download.ok {
            return Err(Failure::assert(
                "download-ok",
                format!("download {case} failed: {:?}", download.reason),
            ));
        }
        if download.reason.is_some() {
            return Err(Failure::assert(
                "download-success-no-reason",
                format!(
                    "download {case} succeeded with reason {:?}",
                    download.reason
                ),
            ));
        }
        if !download.dest_exists {
            return Err(Failure::assert(
                "download-success-present",
                format!("download {case} left no file"),
            ));
        }
        if download.dest_len != Some(PAYLOAD.len() as u64) {
            return Err(Failure::mismatch(
                "download-success-size",
                PAYLOAD.len() as u64,
                &download.dest_len,
            ));
        }
        if download.content_ok != Some(true) {
            return Err(Failure::assert(
                "download-success-bytes",
                format!("download {case} wrote wrong bytes"),
            ));
        }
    } else {
        let expected = match case {
            "short" | "long" => "size-mismatch",
            "bad_sha" => "sha-mismatch",
            "all_fail" | "no_urls" => "all-urls-failed",
            _ => "unknown-case",
        };
        if download.ok {
            return Err(Failure::assert(
                "download-rejected",
                format!("download {case} should have failed"),
            ));
        }
        if download.reason.as_deref() != Some(expected) {
            return Err(Failure::assert(
                "download-reason",
                format!(
                    "download {case} failed with {:?}, expected {expected:?}",
                    download.reason
                ),
            ));
        }
        if download.dest_exists {
            return Err(Failure::assert(
                "download-failure-removed",
                format!("failed download {case} left a file on disk"),
            ));
        }
    }
    Ok(())
}

fn validate_history(history: &[Accepted]) -> Result<(), Failure> {
    if history.is_empty() {
        return Err(Failure::assert(
            "feed-history-nonempty",
            "accepted feed history is empty",
        ));
    }
    for pair in history.windows(2) {
        let prev = &pair[0];
        let next = &pair[1];
        if next.seq <= prev.seq {
            return Err(Failure::assert(
                "feed-history-monotonic",
                format!("accepted seq regressed from {} to {}", prev.seq, next.seq),
            ));
        }
        if next.seq == prev.seq + 1 {
            let feed: Feed = serde_json::from_slice(&next.bytes)
                .map_err(|e| Failure::assert("feed-history-parse", format!("{e}")))?;
            if feed.prev != prev.digest {
                return Err(Failure::mismatch(
                    "feed-chain-prev",
                    &prev.digest,
                    &feed.prev,
                ));
            }
        }
    }
    Ok(())
}

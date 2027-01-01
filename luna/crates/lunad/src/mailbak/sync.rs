// Owned by task C1.
//! The sync engine: one run that brings one `.lunamailbak` file up to date.
//!
//! A run opens the file, signs in with the credential saved for it, reads the
//! account's folder list, and walks the selected folders in order. Each folder
//! is examined read-only and its `UIDVALIDITY` compared; new messages are
//! searched, fetched in batches of [`BATCH`], parsed by
//! [`crate::mailbak::mime`] and committed through the store. Flags are then
//! refreshed and messages the server no longer has are marked as left. Nothing
//! is ever deleted here: a message that leaves its folder stays in the file
//! until the person stages it for removal and saves.
//!
//! The engine blocks on purpose. [`crate::jobs`] runs it on a worker thread and
//! the IMAP client is blocking I/O, so there is no async here. It reports the
//! first failure and returns; it never retries inside a run. A credential-class
//! failure (a refused password, a revoked Microsoft token) sets the file to
//! `reconnect` and stops, because a scheduled sync must not spin against a
//! sign-in that needs the person.
//!
//! After every batch the engine pauses briefly, and while the box is short on
//! memory it waits for room, copying the content indexer's guard. A backup is
//! background work: it must not starve the files and photos people are using.
//!
//! Progress is written to the folder row in the backup file together with each
//! fetched group of messages, so Stop, a failure or a restart resumes after
//! the last stored group instead of downloading its bodies again.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tracing::{debug, info, warn};

use crate::mailbak::auth::microsoft::{self, MicrosoftSignIn};
use crate::mailbak::auth::password::Credential;
use crate::mailbak::errors::MailbakError;
use crate::mailbak::imap::client::{CONNECT_TIMEOUT, Client, Transport};
use crate::mailbak::imap::tls::TlsPolicy;
use crate::mailbak::imap::wire::{Fetch, Folder};
use crate::mailbak::mime;
use crate::mailbak::provider;
use crate::mailbak::store::{NewAttachment, NewEvent, NewMessage, Person, Store};
use crate::secrets;

/// Messages fetched per IMAP command. Small enough that one stalled message
/// cannot hold a huge literal and a killed run only re-reads a little.
const BATCH: usize = 50;

/// Message bodies to ask for in one `FETCH`. The client refuses a reply above
/// 256 MiB, so a count-only batch of 50 large messages can wedge a folder. The
/// size pass splits it by bytes first; this leaves room for the reply's lines
/// and for a server whose reported size is a little low.
const FETCH_BYTES: u64 = 128 * 1024 * 1024;

/// Below this much free memory a batch waits instead of starting.
const MIN_FREE_BYTES: u64 = 320 * 1024 * 1024;

/// How long to wait for memory before a batch goes ahead anyway.
const MEMORY_WAIT: Duration = Duration::from_secs(2);
const MEMORY_TRIES: u32 = 15;

/// A breath between batches, so a slow disk keeps serving people first.
const BATCH_PACE: Duration = Duration::from_millis(50);

/// The port every provider in the table uses when the file does not say.
const DEFAULT_IMAP_PORT: u16 = 993;

/// UIDs per `UID SEARCH` range. A dense range answers in a few kilobytes, so
/// no search line can reach the wire's line cap.
const SEARCH_CHUNK: u32 = 1000;

/// How many UIDs one run searches in one folder. `UIDNEXT` can sit far above
/// the number of messages a folder holds (years of deletions, or a server that
/// reports a nonsense value), and searching every number up to it one chunk at
/// a time would keep a check busy for days. An incremental check keeps what it
/// covered and continues from there on the next run.
const SEARCH_PER_RUN: u32 = 200_000;

/// The flags the schema stores, so a server's extra keywords are dropped.
const STORED_FLAGS: u32 = 0b111;

/// What one sync run needs that is not inside the backup file itself.
#[derive(Debug, Clone)]
pub struct SyncContext {
    /// The data directory holding `mail-credentials/`.
    pub data_dir: PathBuf,
    /// The drive the backup is on, part of its credential key.
    pub drive_id: String,
    /// The backup's drive-relative path, part of its credential key.
    pub rel_path: String,
    /// Set by Stop. Checked between folders and batches, so a run gives the
    /// slot back promptly instead of finishing the whole mailbox.
    pub cancel: Arc<AtomicBool>,
}

impl SyncContext {
    pub fn new(
        data_dir: impl Into<PathBuf>,
        drive_id: impl Into<String>,
        rel_path: impl Into<String>,
        cancel: Arc<AtomicBool>,
    ) -> Self {
        Self {
            data_dir: data_dir.into(),
            drive_id: drive_id.into(),
            rel_path: rel_path.into(),
            cancel,
        }
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }
}

/// What one run did, for the log and for the drive registry's last result.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SyncResult {
    /// Folders that finished without an error.
    pub folders: usize,
    /// Messages newly written to the file.
    pub fetched: usize,
    /// Messages the server returned that could not be stored: above the
    /// literal cap, or deleted from this backup while it was away.
    pub skipped: usize,
    /// Messages left out because they are above the literal cap. Each is
    /// recorded in the file, so the status can say how many are missing.
    pub too_large: usize,
    /// Messages newly marked as left their folder during this run.
    pub left: i64,
    /// The file was paused, so nothing was fetched.
    pub paused: bool,
}

/// Bring one backup file up to date.
///
/// `path` is the file on its mounted drive. The credential is read from
/// `ctx.data_dir` under the drive, path and file id in `ctx`, so a copy or a
/// restored file correctly asks to sign in again instead of using another
/// backup's secret.
pub fn sync_file(ctx: &SyncContext, path: &Path) -> Result<SyncResult, MailbakError> {
    sync_file_with(ctx, path, |host, port, policy| {
        Client::connect(host, port, policy, CONNECT_TIMEOUT)
    })
}

/// The settings one run carries from the file's `meta` table.
struct SyncConfig {
    file_id: String,
    provider: String,
    username: String,
    host: String,
    port: u16,
    policy: TlsPolicy,
    credential: Credential,
    folders: Vec<String>,
}

/// One folder as `LIST` described it, plus the row the store now holds.
struct ListedFolder {
    id: i64,
    role: &'static str,
    selectable: bool,
}

/// [`sync_file`] with the connection injectable, so the tests can speak IMAP
/// over a plain socket to a scripted server.
fn sync_file_with<T, C>(
    ctx: &SyncContext,
    path: &Path,
    connect: C,
) -> Result<SyncResult, MailbakError>
where
    T: Transport,
    C: FnOnce(&str, u16, &TlsPolicy) -> Result<Client<T>, MailbakError>,
{
    if ctx.cancelled() {
        return Err(MailbakError::Cancelled);
    }
    // A file that vanished (a drive pulled out, a file trashed) must not be
    // recreated as a fresh empty backup: that would sync the whole account
    // again into a new file while the real backup is somewhere else.
    if !path.is_file() {
        return Err(MailbakError::Internal(format!(
            "the email backup {} is no longer on its drive",
            path.display()
        )));
    }
    let mut store = Store::open(path)?;
    let initial = store.total_changes();
    let outcome = (|| -> Result<SyncResult, MailbakError> {
        let settings = store.settings()?;
        if settings.paused {
            debug!("email backup is paused; nothing to fetch");
            return Ok(SyncResult {
                paused: true,
                ..SyncResult::default()
            });
        }
        let config = match read_config(&mut store, ctx, settings.folders) {
            Ok(config) => config,
            Err(err) => return Err(report(&mut store, err)),
        };
        let mut client = match connect(&config.host, config.port, &config.policy) {
            Ok(client) => client,
            Err(err) => return Err(report(&mut store, err)),
        };
        // The session is always closed, including after a failed folder: whatever
        // was committed stays, and the next run picks up from `last_uid`.
        let outcome = sync_session(&mut store, ctx, &config, &mut client);
        client.logout();
        match outcome {
            Ok(result) => {
                store.set_last_sync_at(unix_now())?;
                store.clear_problem()?;
                info!(
                    folders = result.folders,
                    fetched = result.fetched,
                    skipped = result.skipped,
                    too_large = result.too_large,
                    left = result.left,
                    "email backup sync finished"
                );
                Ok(result)
            }
            Err(err) => Err(report(&mut store, err)),
        }
    })();
    if store.wrote_since(initial) {
        crate::drives::ram_cache::note_drive_write(&ctx.drive_id);
    }
    outcome
}

/// Read everything a run needs from the file, and the credential from the
/// data directory. A missing credential is the moved-or-restored file case and
/// becomes `needs_reconnect`.
fn read_config(
    store: &mut Store,
    ctx: &SyncContext,
    folders: Vec<String>,
) -> Result<SyncConfig, MailbakError> {
    let file_id = store
        .meta("file_id")?
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| MailbakError::Internal("this email backup has no file id".into()))?;
    let address = store.meta("address")?.unwrap_or_default();
    let address = address.trim().to_string();
    if address.is_empty() {
        return Err(MailbakError::NotSetUp);
    }
    let provider = store.meta("provider")?.unwrap_or_default();
    let provider_row = provider::by_id(&provider);

    let host = match store.meta("host")?.map(|host| host.trim().to_string()) {
        Some(host) if !host.is_empty() => host,
        _ => provider_row
            .map(|row| row.imap_host.to_string())
            .filter(|host| !host.is_empty())
            .ok_or_else(|| {
                MailbakError::Internal("this email backup has no server address".into())
            })?,
    };
    let port = store
        .meta("port")?
        .and_then(|port| port.trim().parse::<u16>().ok())
        .filter(|port| *port != 0)
        .or_else(|| provider_row.map(|row| row.imap_port))
        .unwrap_or(DEFAULT_IMAP_PORT);
    let fingerprint = store.meta("cert_fingerprint")?.unwrap_or_default();
    let policy = if fingerprint.trim().is_empty() {
        TlsPolicy::WebPki
    } else {
        TlsPolicy::PinnedFingerprint(fingerprint)
    };
    let username = store.meta("username")?.unwrap_or_default();
    let username = username.trim();
    let username = if username.is_empty() {
        address.clone()
    } else {
        username.to_string()
    };

    let key = secrets::MailCredentialKey::new(
        ctx.drive_id.as_str(),
        ctx.rel_path.as_str(),
        file_id.as_str(),
    );
    let credential = match secrets::load_mail_credential(&ctx.data_dir, &key) {
        Ok(Some(credential)) => credential,
        Ok(None) => return Err(MailbakError::NeedsReconnect),
        Err(err) => {
            return Err(MailbakError::Internal(format!(
                "could not read this backup's sign-in: {err}"
            )));
        }
    };

    Ok(SyncConfig {
        file_id,
        provider,
        username,
        host,
        port,
        policy,
        credential,
        folders,
    })
}

/// The protocol part of a run, after the file and the connection are ready.
fn sync_session<T: Transport>(
    store: &mut Store,
    ctx: &SyncContext,
    config: &SyncConfig,
    client: &mut Client<T>,
) -> Result<SyncResult, MailbakError> {
    authenticate(client, ctx, config)?;

    let listed = client.list()?;
    let chosen: HashSet<&str> = config.folders.iter().map(String::as_str).collect();
    let known_counts: HashMap<String, i64> = store
        .folders()?
        .into_iter()
        .map(|folder| (folder.name, folder.count))
        .collect();
    let mut folders: HashMap<String, ListedFolder> = HashMap::with_capacity(listed.len());
    for folder in &listed {
        let role = folder_role(folder);
        // The row exists for every folder, so `/folders` can show the whole
        // account and a folder selected before the first sync keeps its name.
        // An unselected folder keeps its last count: only an EXAMINE can bring
        // a fresh one, and only selected folders are examined.
        let count = known_counts.get(&folder.name).copied().unwrap_or(0);
        let id = store.upsert_folder(&folder.name, role, count)?;
        store.set_folder_selected(id, chosen.contains(folder.name.as_str()))?;
        folders.insert(
            folder.name.clone(),
            ListedFolder {
                id,
                role,
                selectable: !is_noselect(folder),
            },
        );
    }

    let mut result = SyncResult::default();
    let mut first_error: Option<MailbakError> = None;
    for name in &config.folders {
        if ctx.cancelled() {
            return Err(MailbakError::Cancelled);
        }
        let Some(folder) = folders.get(name) else {
            debug!(folder = %name, "a selected folder is no longer on the account");
            continue;
        };
        if !folder.selectable {
            debug!(folder = %name, "a selected folder cannot be opened");
            continue;
        }
        match sync_folder(
            store,
            client,
            ctx,
            folder.id,
            name,
            folder.role,
            &mut result,
        ) {
            Ok(()) => result.folders += 1,
            Err(err) if is_credential_error(&err) => return Err(err),
            Err(err) => {
                warn!(folder = %name, error = %err, "email backup folder did not sync");
                if first_error.is_none() {
                    first_error = Some(err);
                }
            }
        }
    }
    match first_error {
        Some(err) => Err(err),
        None => Ok(result),
    }
}

/// Sign in with the saved credential: `LOGIN` for a password or app password,
/// Microsoft's refresh exchange and `AUTHENTICATE XOAUTH2` for Outlook.
fn authenticate<T: Transport>(
    client: &mut Client<T>,
    ctx: &SyncContext,
    config: &SyncConfig,
) -> Result<(), MailbakError> {
    match &config.credential {
        Credential::Password(secret) => match client.login(&config.username, secret.as_str()) {
            Ok(()) => Ok(()),
            // The wizard explains a refusal with the provider's own sentence,
            // so a scheduled sync uses the same text in its log and problem.
            Err(MailbakError::SignInRefused) => {
                Err(MailbakError::sign_in_refused(&config.provider))
            }
            Err(err) => Err(err),
        },
        Credential::MicrosoftRefresh(token) => {
            let key = secrets::MailCredentialKey::new(
                ctx.drive_id.as_str(),
                ctx.rel_path.as_str(),
                config.file_id.as_str(),
            );
            let sign_in = MicrosoftSignIn::new(&ctx.data_dir, key);
            let access = sign_in.refresh(token.as_str())?;
            let sasl = microsoft::xoauth2_string(&config.username, access.token());
            client.authenticate_xoauth2(sasl.as_str())
        }
    }
}

/// Bring one selected folder up to date.
///
/// The order matters: `last_uid` and the held count are read before
/// [`Store::set_folder_uidvalidity`], because a changed `UIDVALIDITY` resets
/// `last_uid` for the re-match that follows.
fn sync_folder<T: Transport>(
    store: &mut Store,
    client: &mut Client<T>,
    ctx: &SyncContext,
    folder_id: i64,
    name: &str,
    role: &str,
    result: &mut SyncResult,
) -> Result<(), MailbakError> {
    if ctx.cancelled() {
        return Err(MailbakError::Cancelled);
    }
    let previous = store
        .folder(name)?
        .ok_or_else(|| MailbakError::Internal(format!("folder row for {name} is missing")))?;
    let mailbox = client.examine(name)?;
    store.upsert_folder(name, role, i64::from(mailbox.exists))?;
    let changed = store.set_folder_uidvalidity(folder_id, mailbox.uidvalidity)?;
    let scan = search_new_uids(client, previous.last_uid, mailbox.uidnext, changed)?;
    // A re-match walks the messages the search found and parks every held row
    // it did not match. That is only safe once the whole folder was searched:
    // a partial scan would park live messages and mark them left. The next run
    // picks up where this one stopped, because `last_uid` is still reset.
    if !scan.complete && (changed || previous.last_uid == 0) && previous.held > 0 {
        return Err(MailbakError::Internal(format!(
            "{name} reports more mail than one check can index; the next check continues"
        )));
    }
    let found = scan.uids;
    let scanned_to = scan.scanned_to;
    let highest_found = found.last().copied().unwrap_or(0);
    debug!(
        folder = %name,
        new = found.len(),
        last_uid = previous.last_uid,
        uidvalidity_changed = changed,
        "syncing an email backup folder"
    );

    // A renumbered folder is re-matched by Message-ID first: the bodies of
    // messages already in the file are not downloaded a second time. A
    // `last_uid` of 0 with messages held is the same job finished late: a
    // changed UIDVALIDITY resets it, and a crash before the first sync's mark
    // leaves it there, so both resume the re-match instead of fetching bodies
    // that are already stored.
    let saved = if changed { 0 } else { previous.last_uid };
    let mut progress = FolderProgress::new(folder_id, found, saved);
    if (changed || previous.last_uid == 0) && previous.held > 0 {
        let rematched = rebase_by_message_id(store, client, name, &progress.found)?;
        progress.mark_many(rematched);
    }
    // A found UID already in the file needs no body. That is the re-match
    // above, and also a message a previous run stored before it was stopped
    // with the mark still below it. Flags and left marks are refreshed for
    // every held UID after the fetch.
    let held = held_uids(store, name)?;
    progress.mark_existing(&held);
    progress.save_progress(store)?;
    let new_uids: Vec<u32> = progress.unhandled().collect();
    fetch_and_store(store, client, ctx, &mut progress, &new_uids, result)?;
    // Every found UID is handled; the search also covered the empty tail up to
    // `scanned_to` (a cut-short pass keeps that end for the next check).
    store.set_last_uid(folder_id, highest_found.max(scanned_to))?;

    // A flag fetch also answers which of the held messages the server still
    // has: a UID it no longer knows gets no FETCH line. That is the list
    // mark_left compares against, without a SEARCH whose line could grow past
    // the wire cap on a large folder.
    let checked = held_uids(store, name)?;
    let present = refresh_flags(store, client, ctx, folder_id, &checked)?;
    let left = store.mark_left(folder_id, &present, unix_now())?;
    result.left += left.marked as i64;
    Ok(())
}

/// How far one check has handled a folder's found UIDs.
///
/// Messages go into the file together with this mark, so a stopped or failed
/// run resumes after the last stored group. The server can answer UIDs in any
/// order, so the mark stops at the first found UID not handled yet rather than
/// jumping to the highest UID of the group just written.
struct FolderProgress {
    folder_id: i64,
    /// Every UID the search found, ascending and unique.
    found: Vec<u32>,
    handled: HashSet<u32>,
    /// The mark already in the file; unchanged saves skip the write check.
    saved: u32,
}

impl FolderProgress {
    fn new(folder_id: i64, found: Vec<u32>, saved: u32) -> Self {
        Self {
            folder_id,
            found,
            handled: HashSet::new(),
            saved,
        }
    }

    fn mark_many(&mut self, uids: impl IntoIterator<Item = u32>) {
        self.handled.extend(uids);
    }

    /// Mark every found UID the file already holds as handled. Those rows need
    /// no body download; the flag refresh later in the check sees them all.
    fn mark_existing(&mut self, held: &[u32]) {
        let existing: Vec<u32> = self
            .found
            .iter()
            .copied()
            .filter(|uid| held.binary_search(uid).is_ok())
            .collect();
        self.handled.extend(existing);
    }

    fn unhandled(&self) -> impl Iterator<Item = u32> + '_ {
        self.found
            .iter()
            .copied()
            .filter(|uid| !self.handled.contains(uid))
    }

    /// Highest found UID where every found UID up to it is handled.
    fn safe_uid(&self) -> u32 {
        let mut safe = 0;
        for uid in &self.found {
            if !self.handled.contains(uid) {
                break;
            }
            safe = *uid;
        }
        safe
    }

    fn save_progress(&mut self, store: &mut Store) -> Result<(), MailbakError> {
        let safe = self.safe_uid();
        if safe > self.saved {
            store.set_last_uid(self.folder_id, safe)?;
            self.saved = safe;
        }
        Ok(())
    }

    /// Insert the group's messages and skipped records and move the mark in
    /// one transaction, never past a UID that is still unhandled.
    fn commit_batch(
        &mut self,
        store: &mut Store,
        messages: &[NewMessage],
        skipped: &[(u32, u64)],
        at: i64,
    ) -> Result<Vec<Option<i64>>, MailbakError> {
        let safe = self.safe_uid();
        let ids = store.save_sync_batch(self.folder_id, messages, skipped, safe, at)?;
        self.saved = self.saved.max(safe);
        Ok(ids)
    }
}

/// The UIDs the file holds for one folder, in a stable order.
///
/// One query for the UID column only: it runs once per folder per sync, and a
/// large folder must not load every header into memory to answer it.
fn held_uids(store: &Store, name: &str) -> Result<Vec<u32>, MailbakError> {
    store.folder_uids(name)
}

/// One search pass over a folder.
struct NewUids {
    uids: Vec<u32>,
    /// The highest UID the pass asked about. Every number up to here was
    /// searched, so `last_uid` may move here even when nothing was found.
    scanned_to: u32,
    /// Whether the pass reached the end of the folder's UID space.
    complete: bool,
}

/// Search the UIDs above `last_uid`, or every UID after a `UIDVALIDITY`
/// change, in ranges small enough that a dense folder's answer stays well
/// under [`crate::mailbak::imap::wire::MAX_LINE`].
///
/// At most [`SEARCH_PER_RUN`] numbers are covered. That is only a limit for a
/// folder whose `UIDNEXT` is far above its message count; a folder renumbered
/// by a `UIDVALIDITY` change is dense, so its whole range is normally one
/// run's work. The caller refuses a partial pass when it would have to
/// re-match, and otherwise resumes above [`NewUids::scanned_to`].
fn search_new_uids<T: Transport>(
    client: &mut Client<T>,
    last_uid: u32,
    uidnext: u32,
    changed: bool,
) -> Result<NewUids, MailbakError> {
    let from = if changed {
        1
    } else {
        last_uid.saturating_add(1)
    };
    if uidnext == 0 {
        // A server that sends no UIDNEXT: ask for everything above the mark
        // in one go. Every real server sends UIDNEXT with EXAMINE, and with
        // no end to bound there is nothing to cut this pass at.
        let mut uids = client.uid_search(&format!("UID {from}:*"))?;
        uids.retain(|uid| *uid >= from);
        uids.sort_unstable();
        uids.dedup();
        let scanned_to = uids.last().copied().unwrap_or(0);
        return Ok(NewUids {
            uids,
            scanned_to,
            complete: true,
        });
    }
    let highest = uidnext.saturating_sub(1);
    let limit = from.saturating_add(SEARCH_PER_RUN - 1).min(highest);
    let mut uids = Vec::new();
    let mut start = from;
    while start <= limit {
        let end = start.saturating_add(SEARCH_CHUNK - 1).min(limit);
        if !pause_between_batches() {
            return Err(MailbakError::OverBudget);
        }
        uids.extend(
            client
                .uid_search(&format!("UID {start}:{end}"))?
                .into_iter()
                .filter(|uid| *uid >= start && *uid <= end),
        );
        if end <= start {
            break;
        }
        start = end.saturating_add(1);
    }
    uids.sort_unstable();
    uids.dedup();
    Ok(NewUids {
        uids,
        scanned_to: limit,
        complete: limit >= highest,
    })
}

/// After `UIDVALIDITY` changed, point the messages already held at their new
/// UIDs and return the UIDs that were matched.
///
/// The server renumbers a folder from scratch, so old and new UIDs can overlap:
/// moving a row straight to its new UID can collide with another row that still
/// holds that number. Every held row is therefore parked on a value above the
/// whole old and new UID space first, then the matches take their final UIDs.
/// Rows that no message matched keep their parking UID and are marked left by
/// the caller, which is exactly what the server said about them.
fn rebase_by_message_id<T: Transport>(
    store: &mut Store,
    client: &mut Client<T>,
    name: &str,
    present: &[u32],
) -> Result<HashSet<u32>, MailbakError> {
    let mut headers: Vec<(u32, String)> = Vec::with_capacity(present.len());
    for batch in present.chunks(BATCH) {
        if !pause_between_batches() {
            return Err(MailbakError::OverBudget);
        }
        for fetch in client.uid_fetch_headers(batch, &["MESSAGE-ID"])? {
            headers.push((fetch.uid, mime::parse(&fetch.data).headers.message_id));
        }
    }
    headers.sort_by_key(|(uid, _)| *uid);

    let mut held: Vec<(i64, u32, String)> = Vec::new();
    for header in store.folder_messages(name)? {
        if let Some((_, uid, message_id)) = store.message_identity(header.id)? {
            held.push((header.id, uid, message_id));
        }
    }

    let mut by_message_id: HashMap<String, Vec<i64>> = HashMap::new();
    for (id, _, message_id) in &held {
        if !message_id.is_empty() {
            by_message_id
                .entry(message_id.clone())
                .or_default()
                .push(*id);
        }
    }
    let mut remap: Vec<(i64, u32)> = Vec::new();
    let mut matched: HashSet<u32> = HashSet::new();
    for (uid, message_id) in &headers {
        if message_id.is_empty() {
            continue;
        }
        let Some(ids) = by_message_id.get_mut(message_id) else {
            continue;
        };
        // A duplicate Message-ID is matched once; the other copy arrives with
        // its own UID in the body pass, as a genuine second message.
        if let Some(id) = ids.pop() {
            remap.push((id, *uid));
            matched.insert(*uid);
        }
    }

    let mut taken: HashSet<u32> = present.iter().copied().collect();
    for (_, uid, _) in &held {
        taken.insert(*uid);
    }
    let mut parks = Vec::with_capacity(held.len());
    let mut candidate = u32::MAX;
    for _ in 0..held.len() {
        while taken.contains(&candidate) {
            candidate = candidate.checked_sub(1).ok_or_else(|| {
                MailbakError::Internal("no free UIDs to renumber a folder".into())
            })?;
        }
        parks.push(candidate);
        taken.insert(candidate);
        candidate = candidate
            .checked_sub(1)
            .ok_or_else(|| MailbakError::Internal("no free UIDs to renumber a folder".into()))?;
    }
    for ((id, _, _), park) in held.iter().zip(&parks) {
        store.set_message_uid(*id, *park)?;
    }
    for (id, uid) in &remap {
        store.set_message_uid(*id, *uid)?;
    }
    debug!(
        folder = %name,
        held = held.len(),
        matched = remap.len(),
        "re-matched a renumbered folder by Message-ID"
    );
    Ok(matched)
}

/// Fetch the bodies of `uids` in batches and store them.
///
/// Each group is written with its progress mark in one transaction, so a stop
/// or failure between groups leaves the file resumable. `progress` covers
/// every UID the folder's search found, including ones handled before the
/// fetch (re-matched or already stored).
fn fetch_and_store<T: Transport>(
    store: &mut Store,
    client: &mut Client<T>,
    ctx: &SyncContext,
    progress: &mut FolderProgress,
    uids: &[u32],
    result: &mut SyncResult,
) -> Result<(), MailbakError> {
    let folder_id = progress.folder_id;
    for batch in uids.chunks(BATCH) {
        if ctx.cancelled() {
            return Err(MailbakError::Cancelled);
        }
        if !pause_between_batches() {
            return Err(MailbakError::OverBudget);
        }
        let sizes = match client.uid_fetch_sizes(batch) {
            Ok(sizes) => sizes,
            Err(MailbakError::ReplyTooLarge) => {
                // The size answer itself was too large. Record the batch as
                // missing and move past it, so the next run cannot ask for the
                // same bytes again.
                let skipped: Vec<(u32, u64)> = batch.iter().map(|uid| (*uid, 0)).collect();
                progress.mark_many(batch.iter().copied());
                let _ = progress.commit_batch(store, &[], &skipped, unix_now())?;
                return Err(MailbakError::ReplyTooLarge);
            }
            Err(err) => return Err(err),
        };
        // A UID the server did not answer is not fetched; it is missing from
        // the backup and the count below records it.
        let known: HashSet<u32> = sizes.iter().map(|(uid, _)| *uid).collect();
        let missing: Vec<u32> = batch
            .iter()
            .copied()
            .filter(|uid| !known.contains(uid))
            .collect();
        result.skipped += missing.len();
        if !missing.is_empty() {
            progress.mark_many(missing);
            progress.save_progress(store)?;
        }
        for group in byte_batches(&sizes, fetch_bytes()) {
            if ctx.cancelled() {
                return Err(MailbakError::Cancelled);
            }
            if !pause_between_batches() {
                return Err(MailbakError::OverBudget);
            }
            let report = match client.uid_fetch_body_report(&group) {
                Ok(report) => report,
                Err(MailbakError::ReplyTooLarge) => {
                    let skipped: Vec<(u32, u64)> = sizes
                        .iter()
                        .filter(|(uid, _)| group.contains(uid))
                        .copied()
                        .collect();
                    progress.mark_many(group.iter().copied());
                    let _ = progress.commit_batch(store, &[], &skipped, unix_now())?;
                    return Err(MailbakError::ReplyTooLarge);
                }
                Err(err) => return Err(err),
            };
            // Sync moves past these UIDs, so write them down: the file is the
            // only place that can say these messages are missing from the
            // backup.
            let too_large = report.too_large;
            if !too_large.is_empty() {
                result.too_large += too_large.len();
            }
            let fetches = report.fetched;
            let returned: HashSet<u32> = fetches.iter().map(|fetch| fetch.uid).collect();
            // The client leaves a message above the literal cap out of the
            // answer.
            result.skipped += group.iter().filter(|uid| !returned.contains(uid)).count();
            let mut messages: Vec<NewMessage> = Vec::with_capacity(fetches.len());
            for fetch in &fetches {
                let mut message = new_message(folder_id, fetch);
                if message.date == 0 {
                    // No Date header: the server's INTERNALDATE is the only
                    // date there is. One extra tiny fetch, only for such a
                    // message.
                    message.date = internal_date(client, fetch.uid).unwrap_or(0);
                }
                messages.push(message);
            }
            progress.mark_many(group.iter().copied());
            let ids = progress.commit_batch(store, &messages, &too_large, unix_now())?;
            let inserted = ids.iter().filter(|id| id.is_some()).count();
            // `None` means the message is tombstoned: the person deleted it
            // from this backup, so it must not come back.
            result.skipped += messages.len() - inserted;
            result.fetched += inserted;
        }
    }
    Ok(())
}

/// Split one count-sized batch into groups whose reported body bytes fit in
/// `budget`. An unknown size is fetched alone, so a server that omits
/// `RFC822.SIZE` cannot recreate the aggregate overrun.
fn byte_batches(sizes: &[(u32, u64)], budget: u64) -> Vec<Vec<u32>> {
    let mut groups = Vec::new();
    let mut current = Vec::new();
    let mut bytes = 0u64;
    for (uid, size) in sizes {
        let size = if *size == 0 {
            budget.saturating_add(1)
        } else {
            *size
        };
        if !current.is_empty() && bytes.saturating_add(size) > budget {
            groups.push(std::mem::take(&mut current));
            bytes = 0;
        }
        current.push(*uid);
        bytes = bytes.saturating_add(size);
    }
    if !current.is_empty() {
        groups.push(current);
    }
    groups
}

/// Ask the server when it received one message, for mail with no Date header.
///
/// A failure is logged and the message keeps date 0: one odd message must not
/// stop the rest of the folder.
fn internal_date<T: Transport>(client: &mut Client<T>, uid: u32) -> Option<i64> {
    match client.uid_fetch_headers(&[uid], &["DATE"]) {
        Ok(rows) => rows.first().and_then(|row| row.internal_date),
        Err(err) => {
            debug!(uid, error = %err, "could not read INTERNALDATE for a message");
            None
        }
    }
}

/// Bring the stored flags up to date for `uids` and return the ones the
/// server still has.
///
/// A UID the server no longer knows gets no FETCH line, so the returned list
/// is exactly the set `mark_left` needs.
fn refresh_flags<T: Transport>(
    store: &mut Store,
    client: &mut Client<T>,
    ctx: &SyncContext,
    folder_id: i64,
    uids: &[u32],
) -> Result<Vec<u32>, MailbakError> {
    let mut present = Vec::with_capacity(uids.len());
    for batch in uids.chunks(BATCH) {
        if ctx.cancelled() {
            return Err(MailbakError::Cancelled);
        }
        if !pause_between_batches() {
            return Err(MailbakError::OverBudget);
        }
        let fetches = client.uid_fetch_flags(batch)?;
        let updates: Vec<(i64, u32, u8)> = fetches
            .iter()
            .map(|fetch| (folder_id, fetch.uid, (fetch.flags & STORED_FLAGS) as u8))
            .collect();
        present.extend(fetches.iter().map(|fetch| fetch.uid));
        store.update_flags_bulk(&updates)?;
    }
    present.sort_unstable();
    present.dedup();
    Ok(present)
}

/// Turn one raw message into the row the store keeps.
fn new_message(folder_id: i64, fetch: &Fetch) -> NewMessage {
    let parsed = mime::parse(&fetch.data);
    let snippet = mime::snippet(&parsed);
    let thread_key = parsed.thread_key;
    let attachments = parsed
        .attachments
        .into_iter()
        .map(|attachment| NewAttachment {
            part_path: attachment.part_path,
            name: attachment.name,
            mime: attachment.mime,
            size: attachment.size,
            blake3: attachment.blake3,
            inline: attachment.inline,
        })
        .collect::<Vec<_>>();
    let events = parsed
        .events
        .into_iter()
        .map(|event| NewEvent {
            title: event.title,
            starts: event.starts,
            ends: event.ends,
            all_day: event.all_day,
            location: event.location,
        })
        .collect::<Vec<_>>();
    let has_attachments = attachments.iter().any(|attachment| !attachment.inline);
    let headers = parsed.headers;
    // The Date header is the truth; INTERNALDATE is what the server received it
    // on, and the fallback for mail with no Date at all.
    let date = if headers.date > 0 {
        headers.date
    } else {
        fetch.internal_date.unwrap_or(0)
    };
    let reported_size = fetch.size.min(i64::MAX as u64) as i64;
    let size = if reported_size > 0 {
        reported_size
    } else {
        fetch.data.len() as i64
    };
    NewMessage {
        folder_id,
        uid: fetch.uid,
        message_id: headers.message_id,
        thread_key,
        date,
        from_name: headers.from_name,
        from_addr: headers.from_addr,
        to: people(headers.to),
        cc: people(headers.cc),
        subject: headers.subject,
        snippet,
        flags: (fetch.flags & STORED_FLAGS) as u8,
        size,
        has_attachments,
        list_id: headers.list_id,
        list_unsubscribe: headers.list_unsubscribe,
        raw_zstd: mime::compress(&fetch.data),
        attachments,
        events,
    }
}

fn people(contacts: Vec<mime::Contact>) -> Vec<Person> {
    contacts
        .into_iter()
        .map(|contact| Person {
            name: contact.name,
            addr: contact.addr,
        })
        .collect()
}

/// The role a folder plays, from the server's special-use attributes first and
/// its name second. Generic servers often send no attributes at all.
fn folder_role(folder: &Folder) -> &'static str {
    for attr in &folder.attrs {
        let role = match attr.to_ascii_lowercase().as_str() {
            "\\inbox" => "inbox",
            "\\sent" => "sent",
            "\\drafts" => "drafts",
            "\\trash" => "trash",
            "\\junk" | "\\spam" => "junk",
            "\\archive" | "\\all" | "\\allmail" => "archive",
            _ => continue,
        };
        return role;
    }
    match folder.name.to_ascii_lowercase().as_str() {
        "inbox" => "inbox",
        "sent" | "sent items" | "sent mail" => "sent",
        "drafts" | "draft" => "drafts",
        "trash" | "deleted items" | "deleted messages" => "trash",
        "junk" | "junk email" | "spam" => "junk",
        "archive" | "archives" | "all mail" => "archive",
        _ => "other",
    }
}

fn is_noselect(folder: &Folder) -> bool {
    folder
        .attrs
        .iter()
        .any(|attr| attr.eq_ignore_ascii_case("\\Noselect"))
}

/// Whether a failure means the sign-in itself is gone. Those set the file to
/// `reconnect` so the scheduler stops trying and the person is asked in the UI.
///
/// [`MailbakError::ServerBusy`] is deliberately absent: the server refused the
/// attempt without judging the password, so the run is retried on its normal
/// window instead of waiting for a person.
fn is_credential_error(err: &MailbakError) -> bool {
    matches!(
        err,
        MailbakError::NeedsReconnect
            | MailbakError::SignInRefused
            | MailbakError::AppPasswordsOff
            | MailbakError::YahooUseAppPassword
            | MailbakError::TokenExpired
    )
}

/// Record the run's failure in the file and return what the caller records.
///
/// A credential-class failure is stored under the `needs_reconnect` code,
/// which is what moves the state machine to reconnect, but its own sentence
/// stays in the file, so the problem shows why the card appeared (a refusal, a
/// revoked Microsoft token, or a missing saved sign-in). Everything else keeps
/// its own contract code and plain sentence.
fn report(store: &mut Store, err: MailbakError) -> MailbakError {
    let (code, message, reported) = if is_credential_error(&err) {
        warn!(code = err.code(), error = %err, "email backup needs to sign in again");
        let reported = MailbakError::NeedsReconnect;
        (reported.code(), err.message(), reported)
    } else {
        (err.code(), err.message(), err)
    };
    // An unfinished file is not a problem to show: the wizard is still open.
    if !matches!(reported, MailbakError::NotSetUp)
        && let Err(save) = store.set_problem(code, &message)
    {
        warn!(error = %save, "could not record the email backup problem");
    }
    reported
}

/// Pause between batches, and give way while the box is short on memory.
/// Returns false when memory is still below the floor after waiting: optional
/// background backup work is deferred to a later run instead of pushing the
/// box into swap or OOM.
///
/// Tests must not depend on how much RAM the machine has free, so the whole
/// guard is compiled out there; the batch size and the protocol are unchanged.
fn pause_between_batches() -> bool {
    #[cfg(test)]
    {
        true
    }
    #[cfg(not(test))]
    {
        for _ in 0..MEMORY_TRIES {
            if crate::budget::meminfo().available_bytes >= MIN_FREE_BYTES {
                break;
            }
            std::thread::sleep(MEMORY_WAIT);
        }
        std::thread::sleep(BATCH_PACE);
        crate::budget::meminfo().available_bytes >= MIN_FREE_BYTES
    }
}

/// Bytes of message bodies to ask for in one FETCH on this box. Smaller boxes
/// cap it to a quarter of free memory so one reply cannot fill the machine.
fn fetch_bytes() -> u64 {
    const MIB: u64 = 1024 * 1024;
    let m = crate::budget::meminfo();
    if m.total_bytes >= 1536 * MIB {
        FETCH_BYTES
    } else {
        (m.available_bytes / 4).clamp(8 * MIB, FETCH_BYTES)
    }
}

fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs().min(i64::MAX as u64) as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpListener, TcpStream};
    use std::thread::{self, JoinHandle};

    use super::*;
    use crate::mailbak::schema;

    const OWNER: &str = "maria@chenfamily.example";
    const FILE_ID: &str = "file_abc";

    const KITCHEN: &str = "Date: Fri, 27 Nov 2026 10:42:31 +0100\r\n\
                           From: Maria Chen <maria@chenbuilds.example>\r\n\
                           To: Luna <luna@example>\r\n\
                           Subject: Kitchen quote\r\n\
                           Message-ID: <quote-1@chenbuilds.example>\r\n\
                           Content-Type: text/plain; charset=utf-8\r\n\
                           \r\n\
                           Thanks for the call. The quote is attached.\r\n";

    const INVOICE: &str = "Date: Sat, 28 Nov 2026 09:00:00 +0100\r\n\
                           From: Rail Co <tickets@rail.example>\r\n\
                           To: Luna <luna@example>\r\n\
                           Subject: Your ticket\r\n\
                           Message-ID: <ticket-7@rail.example>\r\n\
                           Content-Type: text/plain; charset=utf-8\r\n\
                           \r\n\
                           Gate B12, seat 4A.\r\n";

    /// A scripted IMAP server on a plain TCP socket, copied from the client's
    /// own tests: each script writes the answers and checks the commands it got.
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
    /// client can send the bytes. Literals are inlined in the returned string.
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

    fn send_body(socket: &mut TcpStream, seq: u32, uid: u32, body: &str) {
        reply(
            socket,
            &format!(
                "* {seq} FETCH (UID {uid} RFC822.SIZE {} BODY[] {{{}}}\r\n",
                body.len(),
                body.len()
            ),
        );
        reply(socket, body);
        reply(socket, ")\r\n");
    }

    /// Answer the `RFC822.SIZE` prefetch the sync makes before it asks for
    /// bodies, so it can group those by bytes.
    fn send_size(socket: &mut TcpStream, seq: u32, uid: u32, size: usize) {
        reply(
            socket,
            &format!("* {seq} FETCH (UID {uid} RFC822.SIZE {size})\r\n"),
        );
    }

    fn send_headers(socket: &mut TcpStream, seq: u32, uid: u32, message_id: &str) {
        let block = format!("Message-ID: {message_id}\r\n\r\n");
        reply(
            socket,
            &format!(
                "* {seq} FETCH (UID {uid} BODY[HEADER.FIELDS (MESSAGE-ID)] {{{}}}\r\n",
                block.len()
            ),
        );
        reply(socket, &block);
        reply(socket, ")\r\n");
    }

    fn prepare_file(dir: &Path, folders: &[&str]) -> PathBuf {
        let path = dir.join("Fastmail.lunamailbak");
        let mut store = Store::open(&path).unwrap();
        store
            .set_meta_many(&[
                ("file_id", FILE_ID.to_string()),
                ("address", OWNER.to_string()),
                ("provider", "fastmail".to_string()),
                ("signin", "app_password".to_string()),
                ("host", "mail.test".to_string()),
                ("port", "993".to_string()),
                ("security", "tls".to_string()),
                ("folders_selected", serde_json::to_string(folders).unwrap()),
            ])
            .unwrap();
        path
    }

    fn save_credential(dir: &Path) {
        let key = secrets::MailCredentialKey::new("d1", "Fastmail.lunamailbak", FILE_ID);
        secrets::save_mail_credential(dir, &key, &Credential::app_password("secret")).unwrap();
    }

    fn context(dir: &Path) -> SyncContext {
        SyncContext::new(
            dir,
            "d1",
            "Fastmail.lunamailbak",
            Arc::new(AtomicBool::new(false)),
        )
    }

    fn open_scripted(server: &FakeServer) -> Result<Client<TcpStream>, MailbakError> {
        Ok(server.client())
    }

    #[test]
    fn a_cancelled_run_stops_before_opening_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Fastmail.lunamailbak");
        std::fs::write(&path, b"").unwrap();
        let ctx = SyncContext::new(
            dir.path(),
            "d1",
            "Fastmail.lunamailbak",
            Arc::new(AtomicBool::new(true)),
        );
        assert!(matches!(
            sync_file(&ctx, &path),
            Err(MailbakError::Cancelled)
        ));
    }

    #[test]
    fn body_fetches_are_split_by_reported_bytes() {
        let sizes = [(1, 60), (2, 60), (3, 60), (4, 200)];
        assert_eq!(
            byte_batches(&sizes, 128),
            vec![vec![1, 2], vec![3], vec![4]]
        );

        // An unknown size is fetched alone, so it cannot hide an overrun.
        let sizes = [(1, 0), (2, 60), (3, 60)];
        assert_eq!(byte_batches(&sizes, 128), vec![vec![1], vec![2, 3]]);
    }

    #[test]
    fn a_nonsense_uidnext_is_searched_one_bounded_pass() {
        let chunks = SEARCH_PER_RUN / SEARCH_CHUNK;
        let server = FakeServer::start(move |socket| {
            reply(socket, "* OK ready\r\n");
            for number in 1..=chunks {
                let start = (number - 1) * SEARCH_CHUNK + 1;
                let end = start + SEARCH_CHUNK - 1;
                assert_eq!(
                    read_command(socket),
                    format!("a{number} UID SEARCH UID {start}:{end}")
                );
                reply(
                    socket,
                    &format!("* SEARCH\r\na{number} OK SEARCH completed\r\n"),
                );
            }
        });

        let mut client = server.client();
        // A billion-number UID space: the pass covers SEARCH_PER_RUN of it and
        // says so, instead of planning a search per thousand numbers.
        let scan = search_new_uids(&mut client, 0, 1_000_000_000, true).unwrap();
        assert!(scan.uids.is_empty());
        assert_eq!(scan.scanned_to, SEARCH_PER_RUN);
        assert!(!scan.complete, "the rest is left for the next check");
    }

    fn seeded_message(
        folder_id: i64,
        uid: u32,
        message_id: &str,
        subject: &str,
        day: i64,
    ) -> NewMessage {
        NewMessage {
            folder_id,
            uid,
            message_id: message_id.to_string(),
            thread_key: message_id.to_string(),
            date: day,
            from_name: "Old Sender".to_string(),
            from_addr: "old@example".to_string(),
            to: vec![Person {
                name: "Maria".to_string(),
                addr: OWNER.to_string(),
            }],
            cc: Vec::new(),
            subject: subject.to_string(),
            snippet: format!("{subject} snippet"),
            flags: 1,
            size: 64,
            has_attachments: false,
            list_id: String::new(),
            list_unsubscribe: String::new(),
            raw_zstd: format!("raw {subject}").into_bytes(),
            attachments: Vec::new(),
            events: Vec::new(),
        }
    }

    #[test]
    fn imports_new_mail_and_records_progress() {
        let dir = tempfile::tempdir().unwrap();
        let path = prepare_file(dir.path(), &["INBOX"]);
        save_credential(dir.path());

        let server = FakeServer::start(|socket| {
            reply(socket, "* OK ready\r\n");
            assert_eq!(read_command(socket), format!("a1 LOGIN {OWNER} secret"));
            reply(socket, "a1 OK LOGIN completed\r\n");

            assert_eq!(read_command(socket), "a2 LIST \"\" \"*\"");
            reply(
                socket,
                "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\na2 OK LIST completed\r\n",
            );

            assert_eq!(read_command(socket), "a3 EXAMINE \"INBOX\"");
            reply(
                socket,
                "* 2 EXISTS\r\n\
                 * OK [UIDVALIDITY 42] UIDs valid\r\n\
                 * OK [UIDNEXT 3] Predicted next UID\r\n\
                 a3 OK EXAMINE completed\r\n",
            );

            assert_eq!(read_command(socket), "a4 UID SEARCH UID 1:2");
            reply(socket, "* SEARCH 1 2\r\na4 OK SEARCH completed\r\n");

            assert_eq!(read_command(socket), "a5 UID FETCH 1:2 (UID RFC822.SIZE)");
            send_size(socket, 1, 1, KITCHEN.len());
            send_size(socket, 2, 2, INVOICE.len());
            reply(socket, "a5 OK FETCH completed\r\n");

            assert_eq!(
                read_command(socket),
                "a6 UID FETCH 1:2 (UID RFC822.SIZE BODY.PEEK[])"
            );
            send_body(socket, 1, 1, KITCHEN);
            send_body(socket, 2, 2, INVOICE);
            reply(socket, "a6 OK FETCH completed\r\n");

            assert_eq!(read_command(socket), "a7 UID FETCH 1:2 (UID FLAGS)");
            reply(
                socket,
                "* 1 FETCH (UID 1 FLAGS (\\Seen))\r\n\
                 * 2 FETCH (UID 2 FLAGS ())\r\n\
                 a7 OK FETCH completed\r\n",
            );

            assert_eq!(read_command(socket), "a8 LOGOUT");
            reply(socket, "* BYE\r\na8 OK LOGOUT completed\r\n");
        });

        let result = sync_file_with(&context(dir.path()), &path, |_, _, _| {
            open_scripted(&server)
        })
        .unwrap();

        assert_eq!(result.folders, 1);
        assert_eq!(result.fetched, 2);
        assert_eq!(result.skipped, 0);
        assert_eq!(result.left, 0);
        drop(server);

        let store = Store::open_readonly(&path).unwrap();
        let counts = store.counts().unwrap();
        assert_eq!(counts.messages, 2);
        assert_eq!(counts.attachments, 0);
        let inbox = store.folder("INBOX").unwrap().unwrap();
        assert_eq!(inbox.uidvalidity, 42);
        assert_eq!(inbox.last_uid, 2);
        assert_eq!(inbox.count, 2);
        assert!(inbox.selected);
        assert!(store.last_sync_at().unwrap().is_some());
        assert!(store.problem().unwrap().is_none());

        let page = store.conversations(&Default::default()).unwrap();
        assert_eq!(page.total, 2);
        let message = store
            .message_by_message_id(inbox.id, "quote-1@chenbuilds.example")
            .unwrap()
            .unwrap();
        let message = store.message(message).unwrap().unwrap();
        assert_eq!(message.subject, "Kitchen quote");
        assert_eq!(message.from.addr, "maria@chenbuilds.example");
        assert_eq!(message.to[0].addr, "luna@example");
        assert!(!message.pending_delete);
    }

    #[test]
    fn a_missing_credential_asks_to_sign_in_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = prepare_file(dir.path(), &["INBOX"]);

        let err = sync_file(&context(dir.path()), &path).unwrap_err();
        assert_eq!(err, MailbakError::NeedsReconnect);

        let store = Store::open_readonly(&path).unwrap();
        let problem = store.problem().unwrap().unwrap();
        assert_eq!(problem.code, "needs_reconnect");
        assert_eq!(problem.message, MailbakError::NeedsReconnect.message());
        assert_eq!(store.state().unwrap(), "reconnect");
        assert_eq!(store.counts().unwrap().messages, 0);
    }

    #[test]
    fn a_uidvalidity_change_rematches_by_message_id() {
        let dir = tempfile::tempdir().unwrap();
        let path = prepare_file(dir.path(), &["INBOX"]);
        save_credential(dir.path());
        {
            let mut store = Store::open(&path).unwrap();
            let inbox = store.upsert_folder("INBOX", "inbox", 3).unwrap();
            store.set_folder_uidvalidity(inbox, 5).unwrap();
            store.set_last_uid(inbox, 2).unwrap();
            let _ = store
                .insert_message(&seeded_message(inbox, 1, "a@example", "Old A", 1))
                .unwrap();
            let _ = store
                .insert_message(&seeded_message(inbox, 2, "b@example", "Old B", 2))
                .unwrap();
        }

        let server = FakeServer::start(|socket| {
            reply(socket, "* OK ready\r\n");
            assert_eq!(read_command(socket), format!("a1 LOGIN {OWNER} secret"));
            reply(socket, "a1 OK LOGIN completed\r\n");
            assert_eq!(read_command(socket), "a2 LIST \"\" \"*\"");
            reply(
                socket,
                "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\na2 OK LIST completed\r\n",
            );
            assert_eq!(read_command(socket), "a3 EXAMINE \"INBOX\"");
            reply(
                socket,
                "* 3 EXISTS\r\n\
                 * OK [UIDVALIDITY 9] UIDs valid\r\n\
                 * OK [UIDNEXT 4] Predicted next UID\r\n\
                 a3 OK EXAMINE completed\r\n",
            );
            assert_eq!(read_command(socket), "a4 UID SEARCH UID 1:3");
            reply(socket, "* SEARCH 1 2 3\r\na4 OK SEARCH completed\r\n");

            assert_eq!(
                read_command(socket),
                "a5 UID FETCH 1:3 (UID FLAGS INTERNALDATE RFC822.SIZE \
                 BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])"
            );
            send_headers(socket, 1, 1, "c@example");
            send_headers(socket, 2, 2, "a@example");
            send_headers(socket, 3, 3, "b@example");
            reply(socket, "a5 OK FETCH completed\r\n");

            // Only the new message at UID 1 is downloaded; A and B were
            // re-matched without fetching their bodies again.
            assert_eq!(read_command(socket), "a6 UID FETCH 1 (UID RFC822.SIZE)");
            send_size(socket, 1, 1, INVOICE.len());
            reply(socket, "a6 OK FETCH completed\r\n");
            assert_eq!(
                read_command(socket),
                "a7 UID FETCH 1 (UID RFC822.SIZE BODY.PEEK[])"
            );
            send_body(socket, 1, 1, INVOICE);
            reply(socket, "a7 OK FETCH completed\r\n");

            assert_eq!(read_command(socket), "a8 UID FETCH 1:3 (UID FLAGS)");
            reply(
                socket,
                "* 1 FETCH (UID 1 FLAGS ())\r\n\
                 * 2 FETCH (UID 2 FLAGS (\\Seen))\r\n\
                 * 3 FETCH (UID 3 FLAGS ())\r\n\
                 a8 OK FETCH completed\r\n",
            );

            assert_eq!(read_command(socket), "a9 LOGOUT");
            reply(socket, "* BYE\r\na9 OK LOGOUT completed\r\n");
        });

        let result = sync_file_with(&context(dir.path()), &path, |_, _, _| {
            open_scripted(&server)
        })
        .unwrap();
        assert_eq!(result.fetched, 1);
        drop(server);

        let store = Store::open_readonly(&path).unwrap();
        assert_eq!(store.counts().unwrap().messages, 3);
        assert_eq!(store.counts().unwrap().left, 0);
        let inbox = store.folder("INBOX").unwrap().unwrap();
        assert_eq!(inbox.uidvalidity, 9);
        assert_eq!(inbox.last_uid, 3);

        let a = store
            .message_by_message_id(inbox.id, "a@example")
            .unwrap()
            .unwrap();
        assert_eq!(store.message_identity(a).unwrap().unwrap().1, 2);
        let b = store
            .message_by_message_id(inbox.id, "b@example")
            .unwrap()
            .unwrap();
        assert_eq!(store.message_identity(b).unwrap().unwrap().1, 3);
        let c = store
            .message_by_message_id(inbox.id, "ticket-7@rail.example")
            .unwrap()
            .unwrap();
        assert_eq!(store.message(c).unwrap().unwrap().subject, "Your ticket");
    }

    #[test]
    fn a_refused_password_marks_the_backup_for_reconnect() {
        let dir = tempfile::tempdir().unwrap();
        let path = prepare_file(dir.path(), &["INBOX"]);
        save_credential(dir.path());

        let server = FakeServer::start(|socket| {
            reply(socket, "* OK ready\r\n");
            assert_eq!(read_command(socket), format!("a1 LOGIN {OWNER} secret"));
            reply(
                socket,
                "a1 NO [AUTHENTICATIONFAILED] Invalid credentials\r\n",
            );
        });

        let err = sync_file_with(&context(dir.path()), &path, |_, _, _| {
            open_scripted(&server)
        })
        .unwrap_err();
        assert_eq!(err, MailbakError::NeedsReconnect);
        drop(server);

        let store = Store::open_readonly(&path).unwrap();
        let problem = store.problem().unwrap().unwrap();
        assert_eq!(problem.code, "needs_reconnect");
        // The file keeps the provider's reason, not just the generic state
        // sentence, so the problem can say why the sign-in card appeared.
        assert_eq!(problem.message, MailbakError::AppPasswordsOff.message());
        assert_eq!(store.state().unwrap(), "reconnect");
        assert_eq!(store.counts().unwrap().messages, 0);
    }

    #[test]
    fn a_rate_limited_sign_in_is_retried_without_asking_the_person() {
        let dir = tempfile::tempdir().unwrap();
        let path = prepare_file(dir.path(), &["INBOX"]);
        save_credential(dir.path());

        let server = FakeServer::start(|socket| {
            reply(socket, "* OK ready\r\n");
            assert_eq!(read_command(socket), format!("a1 LOGIN {OWNER} secret"));
            reply(
                socket,
                "a1 NO [AUTHENTICATIONFAILED] Too many simultaneous connections. (Failure)\r\n",
            );
        });

        let err = sync_file_with(&context(dir.path()), &path, |_, _, _| {
            open_scripted(&server)
        })
        .unwrap_err();
        assert_eq!(err, MailbakError::ServerBusy);
        drop(server);

        let store = Store::open_readonly(&path).unwrap();
        let problem = store.problem().unwrap().unwrap();
        assert_eq!(problem.code, "server_busy");
        assert_eq!(problem.message, MailbakError::ServerBusy.message());
        // The backup stays ready, so the scheduler retries on its own; the
        // saved password is never thrown away and nobody is asked for it.
        assert_eq!(store.state().unwrap(), "ready");
        assert_eq!(store.counts().unwrap().messages, 0);
    }

    #[test]
    fn a_message_left_out_of_a_fetch_is_counted_and_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let path = prepare_file(dir.path(), &["INBOX"]);
        save_credential(dir.path());

        let server = FakeServer::start(|socket| {
            reply(socket, "* OK ready\r\n");
            assert_eq!(read_command(socket), format!("a1 LOGIN {OWNER} secret"));
            reply(socket, "a1 OK LOGIN completed\r\n");
            assert_eq!(read_command(socket), "a2 LIST \"\" \"*\"");
            reply(
                socket,
                "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\na2 OK LIST completed\r\n",
            );
            assert_eq!(read_command(socket), "a3 EXAMINE \"INBOX\"");
            reply(
                socket,
                "* 2 EXISTS\r\n\
                 * OK [UIDVALIDITY 1] UIDs valid\r\n\
                 * OK [UIDNEXT 3] Predicted next UID\r\n\
                 a3 OK EXAMINE completed\r\n",
            );
            assert_eq!(read_command(socket), "a4 UID SEARCH UID 1:2");
            reply(socket, "* SEARCH 1 2\r\na4 OK SEARCH completed\r\n");
            assert_eq!(read_command(socket), "a5 UID FETCH 1:2 (UID RFC822.SIZE)");
            // UID 1 reports a size above the literal cap, so the server leaves
            // it out of the body answer.
            send_size(socket, 1, 1, 70 * 1024 * 1024);
            send_size(socket, 2, 2, INVOICE.len());
            reply(socket, "a5 OK FETCH completed\r\n");
            assert_eq!(
                read_command(socket),
                "a6 UID FETCH 1:2 (UID RFC822.SIZE BODY.PEEK[])"
            );
            // UID 1 was above the literal cap, so the server sent only UID 2.
            send_body(socket, 2, 2, INVOICE);
            reply(socket, "a6 OK FETCH completed\r\n");
            assert_eq!(read_command(socket), "a7 UID FETCH 2 (UID FLAGS)");
            reply(
                socket,
                "* 2 FETCH (UID 2 FLAGS ())\r\na7 OK FETCH completed\r\n",
            );
            assert_eq!(read_command(socket), "a8 LOGOUT");
            reply(socket, "* BYE\r\na8 OK LOGOUT completed\r\n");
        });

        let result = sync_file_with(&context(dir.path()), &path, |_, _, _| {
            open_scripted(&server)
        })
        .unwrap();
        assert_eq!(result.fetched, 1);
        assert_eq!(result.skipped, 1);
        drop(server);

        let store = Store::open_readonly(&path).unwrap();
        assert_eq!(store.counts().unwrap().messages, 1);
        assert_eq!(store.folder("INBOX").unwrap().unwrap().last_uid, 2);
    }

    #[test]
    fn a_stopped_sync_resumes_after_the_last_saved_group() {
        let dir = tempfile::tempdir().unwrap();
        let path = prepare_file(dir.path(), &["INBOX"]);
        save_credential(dir.path());

        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_for_server = cancel.clone();
        let server = FakeServer::start(move |socket| {
            reply(socket, "* OK ready\r\n");
            assert_eq!(read_command(socket), format!("a1 LOGIN {OWNER} secret"));
            reply(socket, "a1 OK LOGIN completed\r\n");
            assert_eq!(read_command(socket), "a2 LIST \"\" \"*\"");
            reply(
                socket,
                "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\na2 OK LIST completed\r\n",
            );
            assert_eq!(read_command(socket), "a3 EXAMINE \"INBOX\"");
            reply(
                socket,
                "* 2 EXISTS\r\n\
                 * OK [UIDVALIDITY 1] UIDs valid\r\n\
                 * OK [UIDNEXT 3] Predicted next UID\r\n\
                 a3 OK EXAMINE completed\r\n",
            );
            assert_eq!(read_command(socket), "a4 UID SEARCH UID 1:2");
            reply(socket, "* SEARCH 1 2\r\na4 OK SEARCH completed\r\n");
            assert_eq!(read_command(socket), "a5 UID FETCH 1:2 (UID RFC822.SIZE)");
            send_size(socket, 1, 1, 70_000_000);
            send_size(socket, 2, 2, 70_000_000);
            reply(socket, "a5 OK FETCH completed\r\n");
            assert_eq!(
                read_command(socket),
                "a6 UID FETCH 1 (UID RFC822.SIZE BODY.PEEK[])"
            );
            send_body(socket, 1, 1, KITCHEN);
            // Stop before the confirmed group loops to the next one.
            cancel_for_server.store(true, Ordering::Relaxed);
            reply(socket, "a6 OK FETCH completed\r\n");
            assert_eq!(read_command(socket), "a7 LOGOUT");
            reply(socket, "* BYE\r\na7 OK LOGOUT completed\r\n");
        });

        let ctx = SyncContext::new(dir.path(), "d1", "Fastmail.lunamailbak", cancel.clone());
        let err = sync_file_with(&ctx, &path, |_, _, _| open_scripted(&server)).unwrap_err();
        assert_eq!(err, MailbakError::Cancelled);
        drop(server);

        let store = Store::open_readonly(&path).unwrap();
        assert_eq!(store.counts().unwrap().messages, 1);
        assert_eq!(
            store.folder("INBOX").unwrap().unwrap().last_uid,
            1,
            "the stopped run saved the group it stored"
        );
        drop(store);

        let server = FakeServer::start(|socket| {
            reply(socket, "* OK ready\r\n");
            assert_eq!(read_command(socket), format!("a1 LOGIN {OWNER} secret"));
            reply(socket, "a1 OK LOGIN completed\r\n");
            assert_eq!(read_command(socket), "a2 LIST \"\" \"*\"");
            reply(
                socket,
                "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\na2 OK LIST completed\r\n",
            );
            assert_eq!(read_command(socket), "a3 EXAMINE \"INBOX\"");
            reply(
                socket,
                "* 2 EXISTS\r\n\
                 * OK [UIDVALIDITY 1] UIDs valid\r\n\
                 * OK [UIDNEXT 3] Predicted next UID\r\n\
                 a3 OK EXAMINE completed\r\n",
            );
            assert_eq!(read_command(socket), "a4 UID SEARCH UID 2:2");
            reply(socket, "* SEARCH 2\r\na4 OK SEARCH completed\r\n");
            assert_eq!(read_command(socket), "a5 UID FETCH 2 (UID RFC822.SIZE)");
            send_size(socket, 1, 2, INVOICE.len());
            reply(socket, "a5 OK FETCH completed\r\n");
            assert_eq!(
                read_command(socket),
                "a6 UID FETCH 2 (UID RFC822.SIZE BODY.PEEK[])"
            );
            send_body(socket, 1, 2, INVOICE);
            reply(socket, "a6 OK FETCH completed\r\n");
            assert_eq!(read_command(socket), "a7 UID FETCH 1:2 (UID FLAGS)");
            reply(
                socket,
                "* 1 FETCH (UID 1 FLAGS (\\Seen))\r\n\
                 * 2 FETCH (UID 2 FLAGS ())\r\n\
                 a7 OK FETCH completed\r\n",
            );
            assert_eq!(read_command(socket), "a8 LOGOUT");
            reply(socket, "* BYE\r\na8 OK LOGOUT completed\r\n");
        });

        let result = sync_file_with(&context(dir.path()), &path, |_, _, _| {
            open_scripted(&server)
        })
        .unwrap();
        assert_eq!(result.fetched, 1, "only the unsaved group is downloaded");
        assert_eq!(result.skipped, 0);
        drop(server);

        let store = Store::open_readonly(&path).unwrap();
        assert_eq!(store.counts().unwrap().messages, 2);
        assert_eq!(store.folder("INBOX").unwrap().unwrap().last_uid, 2);
        assert!(store.problem().unwrap().is_none());
    }

    #[test]
    fn an_out_of_order_group_does_not_move_the_mark_past_unfetched_mail() {
        let dir = tempfile::tempdir().unwrap();
        let path = prepare_file(dir.path(), &["INBOX"]);
        save_credential(dir.path());

        let server = FakeServer::start(|socket| {
            reply(socket, "* OK ready\r\n");
            assert_eq!(read_command(socket), format!("a1 LOGIN {OWNER} secret"));
            reply(socket, "a1 OK LOGIN completed\r\n");
            assert_eq!(read_command(socket), "a2 LIST \"\" \"*\"");
            reply(
                socket,
                "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\na2 OK LIST completed\r\n",
            );
            assert_eq!(read_command(socket), "a3 EXAMINE \"INBOX\"");
            reply(
                socket,
                "* 2 EXISTS\r\n\
                 * OK [UIDVALIDITY 1] UIDs valid\r\n\
                 * OK [UIDNEXT 3] Predicted next UID\r\n\
                 a3 OK EXAMINE completed\r\n",
            );
            assert_eq!(read_command(socket), "a4 UID SEARCH UID 1:2");
            reply(socket, "* SEARCH 1 2\r\na4 OK SEARCH completed\r\n");
            assert_eq!(read_command(socket), "a5 UID FETCH 1:2 (UID RFC822.SIZE)");
            // Answer the sizes in reverse order, so UID 2's group is fetched
            // and stored before UID 1's.
            send_size(socket, 1, 2, 70_000_000);
            send_size(socket, 2, 1, 70_000_000);
            reply(socket, "a5 OK FETCH completed\r\n");
            assert_eq!(
                read_command(socket),
                "a6 UID FETCH 2 (UID RFC822.SIZE BODY.PEEK[])"
            );
            send_body(socket, 1, 2, INVOICE);
            reply(socket, "a6 OK FETCH completed\r\n");
            assert_eq!(
                read_command(socket),
                "a7 UID FETCH 1 (UID RFC822.SIZE BODY.PEEK[])"
            );
            reply(socket, "a7 NO [UNAVAILABLE] try later\r\n");
            assert_eq!(read_command(socket), "a8 LOGOUT");
            reply(socket, "* BYE\r\na8 OK LOGOUT completed\r\n");
        });

        let err = sync_file_with(&context(dir.path()), &path, |_, _, _| {
            open_scripted(&server)
        })
        .unwrap_err();
        assert!(matches!(err, MailbakError::Internal(_)));
        drop(server);

        let store = Store::open_readonly(&path).unwrap();
        assert_eq!(store.counts().unwrap().messages, 1);
        assert_eq!(
            store.folder("INBOX").unwrap().unwrap().last_uid,
            0,
            "UID 2 is stored, but UID 1 is still unfetched"
        );
        assert_eq!(store.folder_uids("INBOX").unwrap(), vec![2]);
    }

    #[test]
    fn a_paused_backup_does_not_connect() {
        let dir = tempfile::tempdir().unwrap();
        let path = prepare_file(dir.path(), &["INBOX"]);
        {
            let mut store = Store::open(&path).unwrap();
            store.set_setting("paused", "1").unwrap();
        }

        let result = sync_file(&context(dir.path()), &path).unwrap();
        assert!(result.paused);
        assert_eq!(result.fetched, 0);
        let store = Store::open_readonly(&path).unwrap();
        assert_eq!(store.state().unwrap(), "paused");
    }

    #[test]
    fn folder_roles_come_from_attributes_then_the_name() {
        let folder = |name: &str, attrs: &[&str]| Folder {
            name: name.to_string(),
            delimiter: Some('/'),
            attrs: attrs.iter().map(|attr| attr.to_string()).collect(),
        };
        assert_eq!(folder_role(&folder("Courier", &["\\Sent"])), "sent");
        assert_eq!(folder_role(&folder("All Mail", &["\\All"])), "archive");
        assert_eq!(folder_role(&folder("Spam", &[])), "junk");
        assert_eq!(folder_role(&folder("Trash", &[])), "trash");
        assert_eq!(folder_role(&folder("Projects", &[])), "other");
        assert!(is_noselect(&folder("Archive", &["\\Noselect"])));
        assert!(!is_noselect(&folder("Inbox", &["\\HasNoChildren"])));
    }

    #[test]
    fn a_schema_created_file_opens_for_sync() {
        // Guard the file this module writes through: the store must accept a
        // zero-byte file the create dialog made.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("New.lunamailbak");
        std::fs::write(&path, b"").unwrap();
        let store = Store::open(&path).unwrap();
        drop(store);
        let conn = schema::open(&path).unwrap();
        drop(conn);
        assert!(path.metadata().unwrap().len() > 0);
    }
}

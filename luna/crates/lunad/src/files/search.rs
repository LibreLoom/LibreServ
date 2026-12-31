//! File search over the per-drive index.
//!
//! Each drive's `.luna-<uuid>.sqlite3` holds an FTS5 trigram table beside
//! `index_entries`. A search runs in two steps per drive, all drives in
//! parallel:
//!
//! 1. Exact: every word of the query appears in the name.
//! 2. Close: names sharing 3-letter pieces with the query that step 1 did
//!    not already read; keep the ones within a typo or two.
//! 3. Words inside files, then (unless asked not to) passages by meaning.
//!
//! Steps 2 and 3 only run when step 1 doesn't already fill the answer.
//!
//! Candidates are ranked by [`search_rank`](crate::files::search_rank); the
//! caller applies access checks in rank order, so the result limit counts
//! only what the person can actually see.
//!
//! Mail inside an email backup is found twice over: its subject and the
//! people on it are matched here ([`mail_pass`]), because the name index
//! knows a message only by its numeric id, and its body text comes from the
//! drive's content index like any other file. Both kinds of hit name the
//! same virtual path (`Fastmail.lunamailbak/Inbox/981`), so a message can
//! open in the mail viewer wherever it was found.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use rusqlite::{Connection, params};

use crate::files::container;
use crate::files::search_rank::{self, Query, Rank, Tier};
use crate::mailbak::errors::MailbakError;
use crate::mailbak::store::{ConversationQuery, Folder, Store, StoredMessage};

/// A drive to search: its id and where it is mounted.
#[derive(Debug, Clone)]
pub struct DriveRef {
    pub id: String,
    pub mount: PathBuf,
}

/// Mounted drives that have a file index to search. `readonly` drives are
/// searchable but can't be re-read, so `writable_only` leaves them out.
pub fn indexable_drives(central: &Connection, writable_only: bool) -> Vec<DriveRef> {
    crate::db::list_drives(central)
        .unwrap_or_default()
        .into_iter()
        .filter(|d| {
            !d.mount_point.is_empty()
                && (d.state == "as_is" || (!writable_only && d.state == "readonly"))
        })
        .map(|d| DriveRef {
            id: d.id,
            mount: PathBuf::from(d.mount_point),
        })
        .collect()
}

/// Which kinds of entry to return.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum KindFilter {
    #[default]
    All,
    Folders,
    Files,
}

impl KindFilter {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw {
            Some("dir") | Some("folder") | Some("folders") => Self::Folders,
            Some("file") | Some("files") => Self::Files,
            _ => Self::All,
        }
    }
}

/// One search hit from the file index (name, folder path, kind, size, etc.).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchHit {
    pub drive_id: String,
    pub parent: String,
    pub name: String,
    pub kind: String,
    pub size: i64,
    pub modified: i64,
    /// The `.lunamailbak` a virtual message or attachment lives in, for a
    /// result the viewer opens at that message. `None` for ordinary files.
    pub container: Option<String>,
    /// The message a `kind: "message"` hit names.
    pub message_id: Option<i64>,
    /// A mail message's subject, so the result reads as mail and not as a
    /// numeric virtual file name.
    pub subject: Option<String>,
    /// For a mail name or close match, whether the subject (`"subject"`) or
    /// a sender/recipient (`"person"`) matched.
    pub match_detail: Option<&'static str>,
}

#[derive(Debug, Clone)]
pub struct Candidate {
    pub hit: SearchHit,
    pub rank: Rank,
    /// The `content_docs` row when the match came from the file's text, so
    /// the snippet can be made once access is checked.
    pub doc: Option<i64>,
    /// For a meaning match: the passage (char start, length) it came from.
    pub passage: Option<(i64, i64)>,
}

/// Maximum rows examined per search step and drive. If exceeded the caller
/// must say the answer may be incomplete, including when no visible hit exists.
const ROW_BUDGET: i64 = 8192;

/// Search every drive at once; candidates come back best first.
pub fn search_all(
    drives: &[DriveRef],
    query: &Query,
    kind: KindFilter,
) -> anyhow::Result<(Vec<Candidate>, bool)> {
    search_all_with(drives, query, kind, true, |_| false)
}

/// [`search_all`], optionally without the neural passes (what photos show,
/// passages by meaning). Those embed the query with a model, which costs
/// ~1 s per new query on a Wyse 3040; while someone is still typing the web
/// asks without them and fills them in once typing pauses.
///
/// Names holding the query's words are searched first. `names_suffice`
/// sees those candidates, best first; when it says they already fill the
/// answer, the passes that can only rank below them (names a typo away,
/// words inside files, meaning, photos) are skipped. It must only say so
/// when the outcome can't change: the caller counts name matches ranked
/// above [`Tier::Content`] that the person may open. A skipped pass can't
/// mark the answer incomplete, since nothing it finds could be shown.
pub fn search_all_with(
    drives: &[DriveRef],
    query: &Query,
    kind: KindFilter,
    neural: bool,
    names_suffice: impl FnOnce(&[Candidate]) -> bool,
) -> anyhow::Result<(Vec<Candidate>, bool)> {
    let deadline = std::time::Instant::now() + SEARCH_TIMEOUT;
    let terms = &SearchTerms::new(query);
    // Names holding the words, on every drive at once. A drive whose index
    // can't be opened or searched is left out and makes the answer
    // incomplete.
    let mut incomplete = false;
    let mut searched: Vec<(&DriveRef, pool::Pooled, Found)> = Vec::new();
    std::thread::scope(|scope| {
        let handles: Vec<_> = drives
            .iter()
            .map(|drive| {
                scope.spawn(move || {
                    let mut conn = pool::open(&drive.mount)?;
                    set_deadline(&mut conn, Some(deadline));
                    let mut found = exact_pass(&conn, &drive.id, terms, kind, ROW_BUDGET)?;
                    // Mail names live in the backup file, not the index.
                    mail_pass(&conn, &drive.id, &drive.mount, terms, kind, &mut found);
                    found
                        .out
                        .retain(|candidate| !excluded_from_search(&drive.mount, &candidate.hit));
                    Ok::<_, anyhow::Error>((drive, conn, found))
                })
            })
            .collect();
        for handle in handles {
            match handle.join() {
                Ok(Ok(done)) => searched.push(done),
                Ok(Err(error)) => {
                    tracing::warn!(%error, "drive search failed");
                    incomplete = true;
                }
                Err(_) => {
                    tracing::warn!("drive search worker failed");
                    incomplete = true;
                }
            }
        }
    });
    let mut names: Vec<Candidate> = searched
        .iter_mut()
        .flat_map(|(_, _, found)| std::mem::take(&mut found.out))
        .collect();
    sort_candidates(&mut names);
    for candidate in &mut names {
        mark_mail_kind(&mut candidate.hit);
    }
    if names_suffice(&names) {
        for (_, conn, found) in &mut searched {
            set_deadline(conn, None);
            incomplete |= found.incomplete;
        }
        return Ok((names, incomplete));
    }
    // The later passes skip names already found; those left `found.out` above.
    let mut seen_by_drive: HashMap<&str, &mut Seen> = searched
        .iter_mut()
        .map(|(drive, _, found)| {
            found.tracking = true;
            (drive.id.as_str(), &mut found.seen)
        })
        .collect();
    for candidate in &names {
        let hit = &candidate.hit;
        if let Some(seen) = seen_by_drive.get_mut(hit.drive_id.as_str()) {
            seen.insert(&hit.parent, &hit.name);
        }
    }

    // What photos show: one text embedding for every drive. Its time doesn't
    // count against the drives' time limit.
    let embedding = std::time::Instant::now();
    let photo_q = if kind == KindFilter::Folders || !neural {
        None
    } else {
        let _neural = crate::perf::Timer::debug("W11", "search.photo_query");
        crate::files::content::photos::query_vector(&query.norm)
    };
    let photo_q = photo_q.as_ref();
    let deadline = deadline + embedding.elapsed();
    let mut all = names;
    let name_count = all.len();
    std::thread::scope(|scope| {
        let handles: Vec<_> = searched
            .into_iter()
            .map(|(drive, mut conn, mut found)| {
                scope.spawn(move || {
                    set_deadline(&mut conn, Some(deadline));
                    // Close names before the text: a file found both ways
                    // keeps its (better) close-name match.
                    if let Err(error) =
                        close_pass(&conn, &drive.id, terms, kind, ROW_BUDGET, &mut found)
                    {
                        tracing::warn!(%error, "close name search failed");
                        found.incomplete = true;
                    }
                    later_passes(&conn, &drive.id, terms, kind, neural, &mut found);
                    set_deadline(&mut conn, None);
                    if let Some(q) = photo_q {
                        photo_pass(&conn, &drive.id, q, kind, &mut found);
                    }
                    found
                        .out
                        .retain(|candidate| !excluded_from_search(&drive.mount, &candidate.hit));
                    found
                })
            })
            .collect();
        for handle in handles {
            match handle.join() {
                Ok(found) => {
                    all.extend(found.out);
                    incomplete |= found.incomplete;
                }
                Err(_) => {
                    tracing::warn!("drive search worker failed");
                    incomplete = true;
                }
            }
        }
    });
    if all.len() != name_count {
        sort_candidates(&mut all);
    }
    for candidate in &mut all {
        mark_mail_kind(&mut candidate.hit);
    }
    Ok((all, incomplete))
}

/// How long one search may spend inside SQLite per drive. Past it the
/// answer is labelled incomplete.
const SEARCH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

/// Interrupt this connection's queries once `deadline` passes (`None`
/// clears it). SQLite can spend work inside MATCH before yielding a row, so
/// bounding rows alone isn't enough.
fn set_deadline(conn: &mut Connection, deadline: Option<std::time::Instant>) {
    let result = match deadline {
        Some(deadline) => {
            conn.progress_handler(1000, Some(move || std::time::Instant::now() >= deadline))
        }
        None => conn.progress_handler(0, None::<fn() -> bool>),
    };
    if let Err(error) = result {
        tracing::warn!(%error, "could not set the search time limit");
    }
}

/// Request-local work shared by every drive. The later expressions and
/// embedding are prepared only if a drive reaches the relevant pass.
struct SearchTerms<'a> {
    query: &'a Query,
    exact: Option<String>,
    close: OnceLock<Option<String>>,
    close_without_exact: OnceLock<Option<String>>,
    content: OnceLock<Option<String>>,
    meaning: OnceLock<Option<[f32; crate::files::content::m2v::DIM]>>,
}

impl<'a> SearchTerms<'a> {
    fn new(query: &'a Query) -> Self {
        Self {
            query,
            exact: search_rank::fts_match(query, true),
            close: OnceLock::new(),
            close_without_exact: OnceLock::new(),
            content: OnceLock::new(),
            meaning: OnceLock::new(),
        }
    }

    fn close(&self, exact_read: bool) -> Option<&str> {
        let close = self
            .close
            .get_or_init(|| search_rank::fts_match(self.query, false))
            .as_deref()?;
        if !exact_read {
            return Some(close);
        }
        self.close_without_exact
            .get_or_init(|| {
                self.exact
                    .as_deref()
                    .map(|exact| format!("({close}) NOT ({exact})"))
            })
            .as_deref()
    }
}

/// One drive's candidates so far.
#[derive(Default)]
struct Found {
    out: Vec<Candidate>,
    /// Entries already found, so a later pass doesn't add them again.
    seen: Seen,
    incomplete: bool,
    /// Whether the exact pass read rows using its FTS expression. The
    /// close pass leaves those rows out.
    exact_read: bool,
    /// Whether `seen` holds everything in `out`. The exact pass leaves it
    /// empty (a drive's names are unique, so it can't find one twice) and
    /// the first later pass fills it: a quick answer skips the set.
    tracking: bool,
}

/// A folder path is stored once, even if many of its files matched.
#[derive(Default)]
struct Seen(HashMap<String, HashSet<String>>);

impl Seen {
    fn contains(&self, parent: &str, name: &str) -> bool {
        self.0.get(parent).is_some_and(|names| names.contains(name))
    }

    fn insert(&mut self, parent: &str, name: &str) -> bool {
        if let Some(names) = self.0.get_mut(parent) {
            if names.contains(name) {
                return false;
            }
            return names.insert(name.to_owned());
        }
        self.0
            .insert(parent.to_owned(), HashSet::from([name.to_owned()]));
        true
    }
}

impl Found {
    fn track_seen(&mut self) {
        if !self.tracking {
            for candidate in &self.out {
                self.seen.insert(&candidate.hit.parent, &candidate.hit.name);
            }
            self.tracking = true;
        }
    }
}

/// Is this hit's path excluded from Search, through a `.noindex` marker on an
/// ancestor folder or an email backup's own search switch?
fn excluded_from_search(mount: &std::path::Path, hit: &SearchHit) -> bool {
    let path = if hit.parent.is_empty() {
        hit.name.clone()
    } else {
        format!("{}/{}", hit.parent, hit.name)
    };
    crate::photos::excluded_from(mount, &path, crate::photos::IndexPart::Search)
}

fn photo_pass(
    conn: &Connection,
    drive_id: &str,
    q: &[f32; crate::files::content::clip::DIM],
    kind: KindFilter,
    found: &mut Found,
) {
    let _neural = crate::perf::Timer::debug("W11", "search.photos");
    found.track_seen();
    match crate::files::content::photos::candidates(conn, drive_id, q, kind) {
        Ok(hits) => {
            for (hit, sim) in hits {
                if found.seen.contains(&hit.parent, &hit.name) {
                    continue;
                }
                found.out.push(Candidate {
                    rank: Rank {
                        tier: Tier::Photo,
                        score: ((1.0 - sim).clamp(0.0, 2.0) * 1_000_000.0) as u32,
                        typos: 0,
                        file: 1,
                        len: search_rank::normalize(&hit.name).len(),
                    },
                    hit,
                    doc: None,
                    passage: None,
                });
            }
        }
        Err(e) => tracing::debug!(error = %e, "photo search on a drive failed"),
    }
}

// ── Mail inside an email backup ────────────────────────────────────────────
//
// The name index spells a message by its numeric id, which nobody types. Its
// subject and the people on it are in the backup file, so they are matched
// here instead: one store read per backup that the index says exists. Body
// text stays the content indexer's job.

/// Most messages one drive's backups may add to one answer. Like
/// [`CONTENT_LIMIT`], this is a cut of the best matches, not a work limit.
const MAIL_LIMIT: usize = 200;

/// One message a backup matched, with the folder name the index uses for it.
struct MailMatch {
    container: String,
    folder: String,
    message: StoredMessage,
    rank: Rank,
    detail: &'static str,
}

/// Messages in this drive's email backups whose subject or people match.
///
/// The search runs on the drive's index connection, so the backup files are
/// found through `index_fts` (every indexed name containing the extension)
/// rather than by walking the drive. A backup that can't be read is logged
/// and skipped: its mail is not indexed anyway, so the answer is no less
/// complete than the index says it is.
fn mail_pass(
    conn: &Connection,
    drive_id: &str,
    root: &Path,
    terms: &SearchTerms<'_>,
    kind: KindFilter,
    found: &mut Found,
) {
    if kind == KindFilter::Folders || terms.query.is_empty() {
        return;
    }
    let backups = container_files(conn, drive_id);
    if backups.is_empty() {
        return;
    }
    let mut timer = crate::perf::Timer::debug("W10", "search.mail");
    timer.field("drive", drive_id);
    timer.field("backups", backups.len());
    found.track_seen();
    let mut matches = Vec::new();
    for rel in &backups {
        match read_mail(root, rel, terms.query) {
            Ok(hits) => matches.extend(hits),
            Err(error) => {
                tracing::debug!(drive_id, path = %rel, %error, "could not read an email backup for search");
            }
        }
    }
    matches.sort_by(|a, b| a.rank.cmp(&b.rank));
    matches.truncate(MAIL_LIMIT);
    timer.field("hits", matches.len());
    for mail in matches {
        if luna_core::scan::is_hidden_name(&mail.folder) {
            continue;
        }
        let parent = container::join(&mail.container, &mail.folder);
        let name = mail.message.id.to_string();
        if !found.seen.insert(&parent, &name) {
            continue;
        }
        let size = mail.message.size.max(0);
        let modified = mail.message.date;
        found.out.push(Candidate {
            hit: SearchHit {
                drive_id: drive_id.to_string(),
                parent: parent.clone(),
                name: name.clone(),
                kind: "message".to_string(),
                size,
                modified,
                container: Some(mail.container.clone()),
                message_id: Some(mail.message.id),
                subject: Some(mail.message.subject.clone()),
                match_detail: Some(mail.detail),
            },
            rank: mail.rank,
            doc: content_doc(conn, drive_id, &parent, &name, size, modified),
            passage: None,
        });
    }
}

/// Every email backup file on the drive, as a drive-relative path. The FTS
/// trigram index makes this a few rows instead of a scan of every name.
fn container_files(conn: &Connection, drive_id: &str) -> Vec<String> {
    let Ok(mut stmt) = conn.prepare_cached(
        "SELECT e.parent, e.name
           FROM index_fts JOIN index_entries e ON e.rowid = index_fts.rowid
          WHERE index_fts MATCH '\"lunamailbak\"' AND e.drive_id = ?1
            AND e.kind = 'file' AND e.hidden = 0",
    ) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([drive_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    }) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (parent, name) in rows.flatten() {
        if !container::is_mailbak_name(&name) {
            continue;
        }
        let rel = if parent.is_empty() {
            name
        } else {
            format!("{parent}/{name}")
        };
        // A virtual attachment may carry the extension too; only the backup
        // file itself ends a path at the extension, not a path inside one.
        if container::split_ref(&rel).is_some_and(|(_, inner)| inner.is_empty()) {
            out.push(rel);
        }
    }
    out
}

/// Read one backup's messages that the query could name. The subject and
/// people are matched in Rust, so the store's word filter only narrows the
/// rows (it also looks in the snippet; those rows fail [`mail_rank`]).
///
/// The virtual tree lists a message as one file named by its id; a subject
/// and its people are not files, so the backup's own store is read here,
/// read-only, the same reader the mail API uses.
///
/// Mail that left its folder is not in the conversation list; the content
/// index still finds it by its words, and the Left view lists it by hand.
fn read_mail(root: &Path, rel: &str, query: &Query) -> Result<Vec<MailMatch>, MailbakError> {
    let (path, virtual_folders) = {
        let tree = container::Container::open_in_drive(root, rel)?;
        let folders: Vec<String> = tree.list("")?.into_iter().map(|entry| entry.name).collect();
        (tree.path().to_path_buf(), folders)
    };
    if virtual_folders.is_empty() {
        return Ok(Vec::new());
    }
    let store = Store::open_readonly(&path)?;
    let server_folders = store.folders()?;
    let page = store.conversations(&ConversationQuery {
        q: query.norm.clone(),
        flat: true,
        limit: MAIL_LIMIT as i64,
        ..ConversationQuery::default()
    })?;
    let mut out = Vec::new();
    for item in page.items {
        let Some(message) = store.message(item.id)? else {
            continue;
        };
        let Some((rank, detail)) = mail_rank(query, &message) else {
            continue;
        };
        out.push(MailMatch {
            container: rel.to_string(),
            folder: virtual_folder(&server_folders, &virtual_folders, &message.folder),
            message,
            rank,
            detail,
        });
    }
    Ok(out)
}

/// The name the index uses for a server folder. Duplicate names get
/// ` (2)`, so the container's own listing is the source, not the name.
fn virtual_folder(server_folders: &[Folder], virtual_folders: &[String], folder: &str) -> String {
    server_folders
        .iter()
        .position(|known| known.name == folder)
        .and_then(|i| virtual_folders.get(i).cloned())
        .unwrap_or_else(|| container::folder_name(folder))
}

/// Rank a message by what people search it for: its subject and the people
/// on it. A message matched by neither is not a name match at all.
///
/// The score slot orders mail within one tier: the newest first, and a
/// subject match before one that only matched a person. Mail still ranks
/// after a file name match of the same tier (score zero), which is right: a
/// file named what you typed is a closer answer than a message that mentions
/// it.
/// Also says whether the subject or a person won, for the row's match reason.
fn mail_rank(query: &Query, message: &StoredMessage) -> Option<(Rank, &'static str)> {
    let subject = search_rank::rank(query, reply_subject(&message.subject), false);
    let mut person: Option<Rank> = None;
    for who in std::iter::once(&message.from)
        .chain(message.to.iter())
        .chain(message.cc.iter())
    {
        let text = format!("{} {}", who.name, who.addr);
        if let Some(rank) = search_rank::rank(query, &text, false) {
            person = Some(match person {
                Some(best) => best.min(rank),
                None => rank,
            });
        }
    }
    let detail = match (&subject, &person) {
        (None, None) => return None,
        (Some(_), None) => "subject",
        (None, Some(_)) => "person",
        (Some(subject), Some(person)) => {
            if subject <= person {
                "subject"
            } else {
                "person"
            }
        }
    };
    let subject_only = subject.is_some();
    let mut rank = match (subject, person) {
        (None, None) => return None,
        (Some(rank), None) | (None, Some(rank)) => rank,
        (Some(subject), Some(person)) => subject.min(person),
    };
    let days = (message.date.max(0) / 86_400).min(1_000_000) as u32;
    rank.score = (1_000_000 - days) * 2 + u32::from(!subject_only);
    rank.len = search_rank::normalize(reply_subject(&message.subject)).len();
    Some((rank, detail))
}

/// A subject without the `Re:` / `Fwd:` marks a reply carries, so every
/// message of a thread ranks the same and the date decides between them.
fn reply_subject(subject: &str) -> &str {
    let mut text = subject.trim_start();
    loop {
        let rest = if text.get(..3).is_some_and(|start| {
            start.eq_ignore_ascii_case("re:") || start.eq_ignore_ascii_case("fw:")
        }) {
            &text[3..]
        } else if text
            .get(..4)
            .is_some_and(|start| start.eq_ignore_ascii_case("fwd:"))
        {
            &text[4..]
        } else {
            return text;
        };
        text = rest.trim_start();
    }
}

/// The content index row for this message, when one exists, so the page can
/// show the matching words from the message's own text.
fn content_doc(
    conn: &Connection,
    drive_id: &str,
    parent: &str,
    name: &str,
    size: i64,
    modified: i64,
) -> Option<i64> {
    if modified <= 0 {
        return None;
    }
    conn.query_row(
        "SELECT id FROM content_docs
          WHERE drive_id = ?1 AND parent = ?2 AND name = ?3
            AND size = ?4 AND modified = ?5",
        params![drive_id, parent, name, size, modified],
        |row| row.get(0),
    )
    .ok()
}

/// Give a hit that names one message inside an email backup the `message`
/// kind, so the page opens it in the mail viewer rather than Files. Only a
/// path with exactly the folder and message segments counts; an attachment
/// sits one level deeper.
fn mark_mail_kind(hit: &mut SearchHit) {
    if hit.kind != "file" {
        return;
    }
    let path = if hit.parent.is_empty() {
        hit.name.clone()
    } else {
        format!("{}/{}", hit.parent, hit.name)
    };
    let Some((container, inner)) = container::split_ref(&path) else {
        return;
    };
    let mut parts = inner.split('/');
    let (Some(_folder), Some(message), None) = (parts.next(), parts.next(), parts.next()) else {
        return;
    };
    if let Ok(message_id) = message.parse::<i64>() {
        hit.kind = "message".to_string();
        hit.container = Some(container.to_string());
        hit.message_id = Some(message_id);
    }
}

/// Best first: rank, then lowercased name, folder and drive. Only the
/// lowercased name is computed (and only allocated for names that change
/// case), once per candidate; a name match for a common word can bring
/// thousands of candidates (W10).
fn sort_candidates(all: &mut [Candidate]) {
    use std::borrow::Cow;
    if all.len() < 2 {
        return;
    }
    fn lower(name: &str) -> Cow<'_, str> {
        if name
            .bytes()
            .any(|b| b.is_ascii_uppercase() || !b.is_ascii())
        {
            Cow::Owned(name.to_lowercase())
        } else {
            Cow::Borrowed(name)
        }
    }
    let mut order: Vec<(usize, Cow<'_, str>)> = all
        .iter()
        .enumerate()
        .map(|(i, c)| (i, lower(&c.hit.name)))
        .collect();
    order.sort_by(|(a, a_name), (b, b_name)| {
        let (a, b) = (&all[*a], &all[*b]);
        a.rank
            .cmp(&b.rank)
            .then_with(|| a_name.cmp(b_name))
            .then_with(|| a.hit.parent.cmp(&b.hit.parent))
            .then_with(|| a.hit.drive_id.cmp(&b.hit.drive_id))
    });
    // Convert the sorted source indices to a destination for each current
    // slot. Move candidates in place so no second candidate buffer is needed.
    let mut destinations = vec![0; all.len()];
    for (destination, (source, _)) in order.into_iter().enumerate() {
        destinations[source] = destination;
    }
    for source in 0..all.len() {
        while destinations[source] != source {
            let destination = destinations[source];
            all.swap(source, destination);
            destinations.swap(source, destination);
        }
    }
}

/// Search one drive's index. Hidden entries are never returned.
#[cfg(test)]
fn search_drive(
    conn: &mut Connection,
    drive_id: &str,
    query: &Query,
    kind: KindFilter,
) -> anyhow::Result<Vec<Candidate>> {
    Ok(search_drive_bounded(conn, drive_id, query, kind, true)?.0)
}

/// Every pass on one drive, under the usual row budget and time limit.
#[cfg(test)]
fn search_drive_bounded(
    conn: &mut Connection,
    drive_id: &str,
    query: &Query,
    kind: KindFilter,
    neural: bool,
) -> anyhow::Result<(Vec<Candidate>, bool)> {
    search_drive_with_limits(
        conn,
        drive_id,
        query,
        kind,
        ROW_BUDGET,
        Some(SEARCH_TIMEOUT),
        neural,
    )
}

#[cfg(test)]
fn search_drive_with_limits(
    conn: &mut Connection,
    drive_id: &str,
    query: &Query,
    kind: KindFilter,
    row_budget: i64,
    timeout: Option<std::time::Duration>,
    neural: bool,
) -> anyhow::Result<(Vec<Candidate>, bool)> {
    set_deadline(conn, timeout.map(|t| std::time::Instant::now() + t));
    let terms = SearchTerms::new(query);
    let found = exact_pass(conn, drive_id, &terms, kind, row_budget).and_then(|mut found| {
        close_pass(conn, drive_id, &terms, kind, row_budget, &mut found)?;
        later_passes(conn, drive_id, &terms, kind, neural, &mut found);
        Ok(found)
    });
    set_deadline(conn, None);
    let mut found = found?;
    found.out.sort_by(|a, b| a.rank.cmp(&b.rank));
    for candidate in &mut found.out {
        mark_mail_kind(&mut candidate.hit);
    }
    Ok((found.out, found.incomplete))
}

/// Read every row `expr` matches (or, with no expression, every name
/// starting with the query) in rowid order, under a fixed row budget, and
/// keep the names that really match. Returns the rows read.
///
/// Ranking happens after collection; exhausting the budget means neither
/// the order nor the existence of omitted visible matches is known, so the
/// answer is marked incomplete.
fn take(
    conn: &Connection,
    drive_id: &str,
    query: &Query,
    kind: KindFilter,
    expr: Option<&str>,
    row_budget: i64,
    found: &mut Found,
) -> anyhow::Result<usize> {
    let pattern;
    let parameter = match expr {
        Some(expr) => expr,
        None => {
            pattern = like_prefix(query);
            &pattern
        }
    };
    let mut stmt = conn.prepare_cached(page_sql(kind, expr.is_some()))?;
    // One statement for the whole budget: restarting the MATCH for every
    // page re-read the index each time (W10). One extra row distinguishes
    // an exactly full budget from overflow.
    let mut rows = stmt.query(params![parameter, drive_id, row_budget + 1])?;
    let mut examined = 0_i64;
    loop {
        let row = match rows.next() {
            Ok(Some(row)) => row,
            Ok(None) => break,
            Err(e) if interrupted(&e) => {
                found.incomplete = true;
                break;
            }
            Err(e) => return Err(e.into()),
        };
        if examined == row_budget {
            found.incomplete = true;
            break;
        }
        examined += 1;
        let name: String = row.get(1)?;
        let kind: String = row.get(2)?;
        // Only a name that really matches is "found". The fuzzy pass
        // returns files matching any 3-letter piece; marking those seen
        // would hide them from the text search below.
        let Some(rank) = search_rank::rank(query, &name, kind == "dir") else {
            continue;
        };
        let parent: String = row.get(0)?;
        if found.tracking && !found.seen.insert(&parent, &name) {
            continue;
        }
        found.out.push(Candidate {
            hit: SearchHit {
                drive_id: drive_id.into(),
                parent,
                name,
                kind,
                size: row.get(3)?,
                modified: row.get(4)?,
                container: None,
                message_id: None,
                subject: None,
                match_detail: None,
            },
            rank,
            doc: None,
            passage: None,
        });
    }
    Ok(examined as usize)
}

/// Names holding every word of the query (or, for a query too short for
/// the index, starting with it). Each step (this one, then
/// [`close_pass`]) has its own row budget, so typo recall survives exact
/// matches filling theirs, including when those matches are inaccessible.
fn exact_pass(
    conn: &Connection,
    drive_id: &str,
    terms: &SearchTerms<'_>,
    kind: KindFilter,
    row_budget: i64,
) -> anyhow::Result<Found> {
    let mut found = Found::default();
    let mut names_timer = crate::perf::Timer::debug("W10", "search.names");
    names_timer.field("drive", drive_id);
    let rows = take(
        conn,
        drive_id,
        terms.query,
        kind,
        terms.exact.as_deref(),
        row_budget,
        &mut found,
    )?;
    names_timer.field("rows", rows);
    found.exact_read = terms.exact.is_some() && rows > 0;
    Ok(found)
}

/// Names a typo or two away. Every one ranks below every name holding the
/// words and below every match inside a file ([`Tier::Close`]), so it only
/// runs when those don't already fill the answer.
fn close_pass(
    conn: &Connection,
    drive_id: &str,
    terms: &SearchTerms<'_>,
    kind: KindFilter,
    row_budget: i64,
    found: &mut Found,
) -> anyhow::Result<()> {
    // Close matching must not depend on the number of inaccessible names.
    // Leaving out rows the exact pass didn't read only costs time.
    found.track_seen();
    let Some(close) = terms.close(found.exact_read) else {
        return Ok(());
    };
    let mut close_timer = crate::perf::Timer::debug("W10", "search.close");
    close_timer.field("drive", drive_id);
    close_timer.field(
        "rows",
        take(
            conn,
            drive_id,
            terms.query,
            kind,
            Some(close),
            row_budget,
            found,
        )?,
    );
    Ok(())
}

/// Words inside files, then passages by meaning. A file already found by
/// its name keeps that (better) match. Errors here never take name search
/// down; they make the answer incomplete.
fn later_passes(
    conn: &Connection,
    drive_id: &str,
    terms: &SearchTerms<'_>,
    kind: KindFilter,
    neural: bool,
    found: &mut Found,
) {
    if kind == KindFilter::Folders {
        return;
    }
    found.track_seen();
    if let Some(expr) = terms
        .content
        .get_or_init(|| crate::files::content::query::fts_expr(terms.query))
        .as_deref()
    {
        let mut content_timer = crate::perf::Timer::debug("W10", "search.content");
        content_timer.field("drive", drive_id);
        match crate::files::content::query::candidates(conn, drive_id, expr, kind, CONTENT_LIMIT) {
            Ok(hits) => {
                for hit in hits {
                    if !found.seen.insert(&hit.hit.parent, &hit.hit.name) {
                        continue;
                    }
                    let len = search_rank::normalize(&hit.hit.name).len();
                    found.out.push(Candidate {
                        rank: Rank {
                            tier: Tier::Content,
                            score: bm25_score(hit.bm25),
                            typos: 0,
                            file: 1,
                            len,
                        },
                        hit: hit.hit,
                        doc: Some(hit.doc),
                        passage: None,
                    });
                }
            }
            Err(e) if interrupted(&e) => found.incomplete = true,
            Err(e) => {
                tracing::warn!(error = %e, drive_id, "searching inside files failed");
                found.incomplete = true;
            }
        }
    }
    // Passages about the same thing, in other words. Neural search (W11),
    // timed per drive at debug.
    let mut meaning_timer = crate::perf::Timer::debug("W11", "search.meaning");
    meaning_timer.field("drive", drive_id);
    if neural
        && !found.incomplete
        && let Some(qv) = terms
            .meaning
            .get_or_init(|| crate::files::content::meaning::query_vector(&terms.query.words))
            .as_ref()
    {
        // Without this field no neural pass ran (no model, or name search
        // was already cut short).
        meaning_timer.field("ran", true);
        match crate::files::content::meaning::candidates(conn, drive_id, qv, kind) {
            Ok(hits) => {
                for hit in hits {
                    if !found.seen.insert(&hit.hit.parent, &hit.hit.name) {
                        continue;
                    }
                    let len = search_rank::normalize(&hit.hit.name).len();
                    found.out.push(Candidate {
                        rank: Rank {
                            tier: Tier::Meaning,
                            score: ((1.0 - hit.similarity).clamp(0.0, 2.0) * 1_000_000.0) as u32,
                            typos: 0,
                            file: 1,
                            len,
                        },
                        hit: hit.hit,
                        doc: Some(hit.doc),
                        passage: Some(hit.passage),
                    });
                }
            }
            Err(e) if interrupted(&e) => found.incomplete = true,
            Err(e) => {
                tracing::warn!(error = %e, drive_id, "searching inside files failed");
                found.incomplete = true;
            }
        }
    }
}

fn interrupted(e: &rusqlite::Error) -> bool {
    matches!(e, rusqlite::Error::SqliteFailure(code, _) if code.code == rusqlite::ErrorCode::OperationInterrupted)
}

/// Content matches per drive, best first. Ranked by the index, so this is a
/// cut of the best matches, not a work limit.
const CONTENT_LIMIT: usize = 200;

/// BM25 (negative; more negative is better) as a sortable integer.
fn bm25_score(bm25: f64) -> u32 {
    (1_000_000_000.0 + bm25 * 1000.0).clamp(0.0, u32::MAX as f64) as u32
}

/// The rows [`take`] reads: names matching the FTS expression, or
/// for a query too short for it, names starting with the query.
fn page_sql(kind: KindFilter, fts: bool) -> &'static str {
    macro_rules! by_kind {
        ($from:literal, $order:literal) => {
            match kind {
                KindFilter::All => concat!($from, $order),
                KindFilter::Folders => concat!($from, " AND index_entries.kind = 'dir'", $order),
                KindFilter::Files => concat!($from, " AND index_entries.kind != 'dir'", $order),
            }
        };
    }
    if fts {
        by_kind!(
            "SELECT index_entries.parent, index_entries.name, index_entries.kind, index_entries.size, index_entries.modified FROM index_fts JOIN index_entries ON index_entries.rowid = index_fts.rowid WHERE index_fts MATCH ?1 AND index_entries.hidden = 0 AND index_entries.drive_id = ?2 AND index_fts.rowid > 0",
            " ORDER BY index_fts.rowid LIMIT ?3"
        )
    } else {
        // Rowid order straight off the table (NOT INDEXED): through an index
        // SQLite would read every matching row and sort it.
        by_kind!(
            "SELECT index_entries.parent, index_entries.name, index_entries.kind, index_entries.size, index_entries.modified FROM index_entries NOT INDEXED WHERE index_entries.name LIKE ?1 ESCAPE '\\' AND index_entries.hidden = 0 AND index_entries.drive_id = ?2 AND index_entries.rowid > 0",
            " ORDER BY index_entries.rowid LIMIT ?3"
        )
    }
}

/// `LIKE` pattern for names starting with the query (too short for the index).
fn like_prefix(query: &Query) -> String {
    let escaped = query
        .norm
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    format!("{escaped}%")
}

/// Drive databases kept open for a few seconds between searches. Search as
/// you type asks once per keystroke (W10); a fresh connection each time
/// re-reads the schema, re-prepares the statements and starts with an empty
/// page cache. An idle connection is closed after [`pool::KEEP`], well
/// inside the time eject and erase keep retrying a busy unmount.
mod pool {
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    use rusqlite::Connection;

    pub(super) const KEEP: Duration = Duration::from_secs(3);
    /// Idle connections kept per drive database.
    const MAX_IDLE: usize = 1;
    /// Page cache of a search connection, KiB. A common word's rows are
    /// spread over the names table: for 7.4k matches in 150k names, 16 MiB
    /// read them about a fifth faster than the 4 MiB drive default.
    const CACHE_KIB: i64 = 16 * 1024;

    /// The database file and its identity: a reformatted or swapped drive
    /// at the same mount point is another file.
    type Key = (PathBuf, u64, u64);

    #[derive(Default)]
    struct State {
        idle: HashMap<Key, Vec<(Connection, Instant)>>,
        reaper: bool,
    }

    static STATE: Mutex<Option<State>> = Mutex::new(None);

    fn key_of(path: &Path) -> Option<Key> {
        use std::os::unix::fs::MetadataExt;
        let meta = std::fs::metadata(path).ok()?;
        Some((path.to_path_buf(), meta.dev(), meta.ino()))
    }

    /// A drive database connection that goes back to the pool when dropped.
    pub(super) struct Pooled {
        conn: Option<Connection>,
        key: Option<Key>,
    }

    impl std::ops::Deref for Pooled {
        type Target = Connection;
        fn deref(&self) -> &Connection {
            self.conn
                .as_ref()
                .expect("connection is present until drop")
        }
    }

    impl std::ops::DerefMut for Pooled {
        fn deref_mut(&mut self) -> &mut Connection {
            self.conn
                .as_mut()
                .expect("connection is present until drop")
        }
    }

    impl Drop for Pooled {
        fn drop(&mut self) {
            let (Some(mut conn), Some(key)) = (self.conn.take(), self.key.take()) else {
                return;
            };
            super::set_deadline(&mut conn, None);
            // A connection left inside a transaction is not reused.
            if !conn.is_autocommit() {
                return;
            }
            let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
            let state = guard.get_or_insert_with(State::default);
            let list = state.idle.entry(key).or_default();
            if list.len() >= MAX_IDLE {
                return;
            }
            list.push((conn, Instant::now()));
            if !state.reaper {
                state.reaper = true;
                let spawned = std::thread::Builder::new()
                    .name("search-db-pool".into())
                    .spawn(reap);
                if spawned.is_err() {
                    state.reaper = false;
                    state.idle.clear();
                }
            }
        }
    }

    /// Open (or reuse) the search connection to the drive mounted at `root`.
    pub(super) fn open(root: &Path) -> anyhow::Result<Pooled> {
        if let Some(key) = crate::drives::drive_db::find_db_file(root).and_then(|p| key_of(&p)) {
            let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(state) = guard.as_mut() {
                // Connections to a file that is no longer there go now.
                state
                    .idle
                    .retain(|k, _| k.0 != key.0 || (k.1, k.2) == (key.1, key.2));
                if let Some((conn, _)) = state.idle.get_mut(&key).and_then(Vec::pop) {
                    return Ok(Pooled {
                        conn: Some(conn),
                        key: Some(key),
                    });
                }
            }
        }
        let conn = crate::drives::drive_db::open(root)?;
        conn.pragma_update(None, "cache_size", -CACHE_KIB)?;
        let key = conn.path().and_then(|p| key_of(Path::new(p)));
        Ok(Pooled {
            conn: Some(conn),
            key,
        })
    }

    /// Close idle connections once they pass [`KEEP`]; ends when none are left.
    fn reap() {
        let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            let Some(state) = guard.as_mut() else {
                return;
            };
            let now = Instant::now();
            let mut closing = Vec::new();
            let mut next: Option<Instant> = None;
            for list in state.idle.values_mut() {
                let mut i = 0;
                while i < list.len() {
                    let due = list[i].1 + KEEP;
                    if due <= now {
                        closing.push(list.swap_remove(i));
                    } else {
                        next = Some(next.map_or(due, |n| n.min(due)));
                        i += 1;
                    }
                }
            }
            state.idle.retain(|_, list| !list.is_empty());
            let Some(next) = next else {
                state.reaper = false;
                drop(guard);
                drop(closing);
                return;
            };
            drop(guard);
            drop(closing);
            std::thread::sleep(next.saturating_duration_since(Instant::now()));
            guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::FileEntry;
    use crate::files::index::{forget_dir_tree, replace_dir};
    use crate::files::search_rank::Tier;

    fn entry(name: &str, kind: &str, hidden: bool) -> FileEntry {
        FileEntry {
            name: name.into(),
            kind: kind.into(),
            size: 7,
            modified: 3,
            hidden,
            saving: false,
            save_failed: false,
            original_name: None,
            original_path: None,
            link_target: None,
            caps: String::new(),
            private: false,
            in_private: false,
        }
    }

    fn drive_conn(dir: &std::path::Path) -> Connection {
        let marker = luna_core::marker::Marker::new("d1", "D");
        crate::drives::drive_db::create(dir, &marker, &luna_core::marker::pick_prefix(dir).unwrap())
            .unwrap()
    }

    fn names(conn: &mut Connection, q: &str, kind: KindFilter) -> Vec<String> {
        search_drive(conn, "d1", &Query::new(q), kind)
            .unwrap()
            .into_iter()
            .map(|c| c.hit.name)
            .collect()
    }

    #[test]
    fn finds_files_and_folders_by_their_own_name_only() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = drive_conn(dir.path());
        replace_dir(
            &conn,
            "d1",
            "",
            1,
            &[
                entry("Taxes", "dir", false),
                entry("notes.txt", "file", false),
            ],
        )
        .unwrap();
        replace_dir(
            &conn,
            "d1",
            "Taxes",
            1,
            &[entry("return 2024.pdf", "file", false)],
        )
        .unwrap();

        // A folder's name finds the folder, not everything inside it.
        assert_eq!(names(&mut conn, "taxes", KindFilter::All), ["Taxes"]);
        assert_eq!(names(&mut conn, "taxes", KindFilter::Folders), ["Taxes"]);
        assert!(names(&mut conn, "taxes", KindFilter::Files).is_empty());
        assert_eq!(
            names(&mut conn, "return 2024", KindFilter::All),
            ["return 2024.pdf"]
        );
    }

    #[test]
    fn a_name_matching_only_some_words_does_not_hide_the_files_text() {
        use crate::files::content::store::{self, State};
        let dir = tempfile::tempdir().unwrap();
        let mut conn = drive_conn(dir.path());
        replace_dir(
            &conn,
            "d1",
            "docs",
            1,
            &[store::tests::file("invoice-4417.txt", 5, 1)],
        )
        .unwrap();
        for p in store::pending(&conn, "d1", true, 100).unwrap() {
            store::record(
                &conn,
                "d1",
                &p,
                State::Text,
                "",
                Some("Plumbing invoice: kitchen sink repair"),
            )
            .unwrap();
        }

        // "invoice" is in the name, "plumbing" only in the text: the fuzzy
        // name pass returns the file but it isn't a name match, so the text
        // search must still get to report it.
        assert_eq!(
            names(&mut conn, "plumbing invoice", KindFilter::All),
            ["invoice-4417.txt"]
        );
    }

    #[test]
    fn names_that_fill_the_answer_skip_the_search_inside_files() {
        use crate::files::content::store::{self, State};
        let dir = tempfile::tempdir().unwrap();
        let conn = drive_conn(dir.path());
        replace_dir(
            &conn,
            "d1",
            "docs",
            1,
            &[
                store::tests::file("invoice march.txt", 5, 1),
                store::tests::file("notes.txt", 5, 1),
            ],
        )
        .unwrap();
        for p in store::pending(&conn, "d1", true, 100).unwrap() {
            store::record(
                &conn,
                "d1",
                &p,
                State::Text,
                "",
                Some("the invoice for march"),
            )
            .unwrap();
        }
        drop(conn);
        let drives = [DriveRef {
            id: "d1".into(),
            mount: dir.path().to_path_buf(),
        }];
        let query = Query::new("invoice");
        let search = |suffice: bool| {
            let mut seen = Vec::new();
            let (got, incomplete) =
                search_all_with(&drives, &query, KindFilter::All, false, |names| {
                    seen = names.iter().map(|c| c.hit.name.clone()).collect();
                    suffice
                })
                .unwrap();
            assert!(!incomplete);
            let got: Vec<String> = got.into_iter().map(|c| c.hit.name).collect();
            (seen, got)
        };
        // The check sees only name matches.
        let (seen, got) = search(false);
        assert_eq!(seen, ["invoice march.txt"]);
        assert_eq!(got, ["invoice march.txt", "notes.txt"]);
        let (seen, got) = search(true);
        assert_eq!(seen, ["invoice march.txt"]);
        assert_eq!(got, ["invoice march.txt"]);
    }

    #[test]
    fn names_that_fill_the_answer_skip_the_close_pass() {
        let dir = tempfile::tempdir().unwrap();
        let conn = drive_conn(dir.path());
        insert_names(
            &conn,
            ["holiday 1.pdf", "holiday 2.pdf", "holidya.pdf"].map(String::from),
        );
        drop(conn);
        let drives = [DriveRef {
            id: "d1".into(),
            mount: dir.path().to_path_buf(),
        }];
        let query = Query::new("holiday");
        let search = |suffice: bool| {
            let mut seen = Vec::new();
            let (got, incomplete) =
                search_all_with(&drives, &query, KindFilter::All, false, |names| {
                    seen = names.iter().map(|c| c.hit.name.clone()).collect();
                    suffice
                })
                .unwrap();
            assert!(!incomplete);
            let got: Vec<String> = got.into_iter().map(|c| c.hit.name).collect();
            (seen, got)
        };
        // The check sees only names holding the words, never the typo.
        let (seen, got) = search(false);
        assert_eq!(seen, ["holiday 1.pdf", "holiday 2.pdf"]);
        assert_eq!(got, ["holiday 1.pdf", "holiday 2.pdf", "holidya.pdf"]);
        let (seen, got) = search(true);
        assert_eq!(seen, ["holiday 1.pdf", "holiday 2.pdf"]);
        assert_eq!(got, ["holiday 1.pdf", "holiday 2.pdf"]);

        // The marker also filters the close match when the name pass falls through.
        std::fs::write(dir.path().join(crate::photos::NO_INDEX_MARKER), b"").unwrap();
        let (seen, got) = search(false);
        assert!(seen.is_empty());
        assert!(got.is_empty());
    }

    #[test]
    fn folders_show_up_and_rank_ahead_of_same_tier_files() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = drive_conn(dir.path());
        replace_dir(
            &conn,
            "d1",
            "",
            1,
            &[
                entry("holiday.txt", "file", false),
                entry("holiday photos", "dir", false),
            ],
        )
        .unwrap();
        let got = search_drive(&mut conn, "d1", &Query::new("holiday"), KindFilter::All).unwrap();
        assert_eq!(got[0].hit.name, "holiday photos");
        assert_eq!(got[0].hit.kind, "dir");
        assert_eq!(got[0].rank.tier, Tier::Prefix);
    }

    #[test]
    fn hidden_entries_are_never_found() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = drive_conn(dir.path());
        replace_dir(&conn, "d1", "", 1, &[entry(".secret-notes", "file", true)]).unwrap();
        assert!(names(&mut conn, "secret", KindFilter::All).is_empty());
    }

    #[test]
    fn kind_words_do_not_match_everything() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = drive_conn(dir.path());
        replace_dir(&conn, "d1", "", 1, &[entry("beach.jpg", "file", false)]).unwrap();
        assert!(names(&mut conn, "file", KindFilter::All).is_empty());
        assert!(names(&mut conn, "dir", KindFilter::All).is_empty());
    }

    #[test]
    fn typos_find_close_names_but_rank_below_real_matches() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = drive_conn(dir.path());
        replace_dir(
            &conn,
            "d1",
            "",
            1,
            &[
                entry("passport.pdf", "file", false),
                entry("my pasport scan.pdf", "file", false),
                entry("unrelated.txt", "file", false),
            ],
        )
        .unwrap();
        let got = search_drive(&mut conn, "d1", &Query::new("pasport"), KindFilter::All).unwrap();
        let order: Vec<&str> = got.iter().map(|c| c.hit.name.as_str()).collect();
        assert_eq!(order, ["my pasport scan.pdf", "passport.pdf"]);
        assert_eq!(got[1].rank.tier, Tier::Close);
    }

    #[test]
    fn short_queries_match_name_starts() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = drive_conn(dir.path());
        replace_dir(
            &conn,
            "d1",
            "",
            1,
            &[
                entry("ab notes", "file", false),
                entry("cab", "file", false),
            ],
        )
        .unwrap();
        assert_eq!(names(&mut conn, "ab", KindFilter::All), ["ab notes"]);
    }

    #[test]
    fn separators_and_accents_are_ignored() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = drive_conn(dir.path());
        replace_dir(
            &conn,
            "d1",
            "",
            1,
            &[
                entry("IMG_0019.jpg", "file", false),
                entry("Café menu.pdf", "file", false),
            ],
        )
        .unwrap();
        assert_eq!(
            names(&mut conn, "img 0019", KindFilter::All),
            ["IMG_0019.jpg"]
        );
        assert_eq!(names(&mut conn, "cafe", KindFilter::All), ["Café menu.pdf"]);
    }

    #[test]
    fn the_search_table_follows_replaced_and_forgotten_rows() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = drive_conn(dir.path());
        replace_dir(
            &conn,
            "d1",
            "docs",
            1,
            &[entry("old name.txt", "file", false)],
        )
        .unwrap();
        assert_eq!(
            names(&mut conn, "old name", KindFilter::All),
            ["old name.txt"]
        );

        replace_dir(
            &conn,
            "d1",
            "docs",
            2,
            &[entry("new name.txt", "file", false)],
        )
        .unwrap();
        assert!(names(&mut conn, "old name", KindFilter::All).is_empty());
        assert_eq!(
            names(&mut conn, "new name", KindFilter::All),
            ["new name.txt"]
        );

        // Re-listing the same name updates in place rather than duplicating it.
        replace_dir(
            &conn,
            "d1",
            "docs",
            3,
            &[entry("new name.txt", "file", false)],
        )
        .unwrap();
        assert_eq!(names(&mut conn, "new name", KindFilter::All).len(), 1);

        forget_dir_tree(&conn, "d1", "docs").unwrap();
        assert!(names(&mut conn, "new name", KindFilter::All).is_empty());
    }

    #[test]
    fn fts_page_uses_fts_rowid_order_without_a_sort() {
        let dir = tempfile::tempdir().unwrap();
        let conn = drive_conn(dir.path());
        let sql = format!("EXPLAIN QUERY PLAN {}", page_sql(KindFilter::All, true));
        let mut stmt = conn.prepare(&sql).unwrap();
        let plan = stmt
            .query_map(params!["\"bud\"", "d1", 256], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert!(
            !plan.iter().any(|line| line.contains("TEMP B-TREE")),
            "{plan:?}"
        );
    }

    #[test]
    fn short_query_page_uses_rowid_order_without_a_sort() {
        let dir = tempfile::tempdir().unwrap();
        let conn = drive_conn(dir.path());
        let sql = format!("EXPLAIN QUERY PLAN {}", page_sql(KindFilter::All, false));
        let mut stmt = conn.prepare(&sql).unwrap();
        let plan = stmt
            .query_map(params!["re%", "d1", 256], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert!(
            !plan
                .iter()
                .any(|line| line.contains("TEMP B-TREE") || line.contains("INDEX")),
            "{plan:?}"
        );
    }

    fn insert_names(conn: &Connection, names: impl IntoIterator<Item = String>) {
        for name in names {
            conn.execute("INSERT INTO index_entries (drive_id,parent,name,kind,size,modified,hidden) VALUES ('d1','',?1,'file',1,1,0)", params![name]).unwrap();
        }
    }

    #[test]
    fn the_close_pass_does_not_reread_exact_matches() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = drive_conn(dir.path());
        insert_names(&conn, (0..20).map(|i| format!("report {i:02}.pdf")));
        insert_names(&conn, ["reprot.pdf".to_string()]);
        // The exact pass reads exactly its budget; the close pass only has
        // the typo left to read, so nothing was cut short.
        let (got, incomplete) = search_drive_with_limits(
            &mut conn,
            "d1",
            &Query::new("repor"),
            KindFilter::All,
            20,
            None,
            false,
        )
        .unwrap();
        assert!(!incomplete);
        assert_eq!(got.len(), 21);
        assert_eq!(got.last().unwrap().hit.name, "reprot.pdf");
        assert_eq!(got.last().unwrap().rank.tier, Tier::Close);
    }

    #[test]
    fn a_long_phrase_finds_its_close_name_past_names_sharing_pieces() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = drive_conn(dir.path());
        // Plenty of names share pieces with the phrase without being close
        // to every word of it.
        insert_names(
            &conn,
            (0..100).map(|i| format!("summer receipts from {i:03}.pdf")),
        );
        insert_names(&conn, ["Receipts from the sumer holiday.pdf".to_string()]);
        let (got, incomplete) = search_drive_with_limits(
            &mut conn,
            "d1",
            &Query::new("receipts from the summer holiday"),
            KindFilter::All,
            20,
            None,
            false,
        )
        .unwrap();
        assert!(!incomplete);
        let names: Vec<&str> = got.iter().map(|c| c.hit.name.as_str()).collect();
        assert_eq!(names, ["Receipts from the sumer holiday.pdf"]);
        assert_eq!(got[0].rank.tier, Tier::Close);
    }

    #[test]
    fn work_budget_reports_incomplete_even_when_matches_are_omitted() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = drive_conn(dir.path());
        for i in 0..=ROW_BUDGET {
            conn.execute("INSERT INTO index_entries (drive_id,parent,name,kind,size,modified,hidden) VALUES ('d1','',?1,'file',1,1,0)", params![format!("budget {i:05}.txt")]).unwrap();
        }
        let (_, incomplete) = search_drive_bounded(
            &mut conn,
            "d1",
            &Query::new("budget"),
            KindFilter::All,
            true,
        )
        .unwrap();
        assert!(incomplete);
    }

    #[test]
    fn row_budget_distinguishes_exact_limit_from_an_omitted_match() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = drive_conn(dir.path());
        for i in 0..3 {
            conn.execute("INSERT INTO index_entries (drive_id,parent,name,kind,size,modified,hidden) VALUES ('d1','',?1,'file',1,1,0)", params![format!("budget {i}.txt")]).unwrap();
        }
        let query = Query::new("budget");
        let (exact, incomplete) =
            search_drive_with_limits(&mut conn, "d1", &query, KindFilter::All, 3, None, true)
                .unwrap();
        assert_eq!(exact.len(), 3);
        assert!(!incomplete);
        conn.execute("INSERT INTO index_entries (drive_id,parent,name,kind,size,modified,hidden) VALUES ('d1','',?1,'file',1,1,0)", params!["budget visible.txt"]).unwrap();
        let (limited, incomplete) =
            search_drive_with_limits(&mut conn, "d1", &query, KindFilter::All, 3, None, true)
                .unwrap();
        assert_eq!(limited.len(), 3);
        assert!(
            limited
                .iter()
                .all(|candidate| candidate.hit.name != "budget visible.txt")
        );
        assert!(incomplete);
    }

    #[test]
    fn search_all_marks_an_unreadable_index_incomplete() {
        let dir = tempfile::tempdir().unwrap();
        let good = dir.path().join("good");
        std::fs::create_dir_all(&good).unwrap();
        let conn = drive_conn(&good);
        replace_dir(&conn, "good", "", 1, &[entry("budget.txt", "file", false)]).unwrap();
        let drives = [
            DriveRef {
                id: "missing".into(),
                mount: dir.path().join("missing"),
            },
            DriveRef {
                id: "good".into(),
                mount: good,
            },
        ];
        let (hits, incomplete) =
            search_all(&drives, &Query::new("budget"), KindFilter::All).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].hit.name, "budget.txt");
        assert!(incomplete);
    }

    #[test]
    fn search_all_merges_drives_in_rank_order() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a");
        let b = dir.path().join("b");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        let marker_a = luna_core::marker::Marker::new("da", "A");
        let conn_a = crate::drives::drive_db::create(
            &a,
            &marker_a,
            &luna_core::marker::pick_prefix(&a).unwrap(),
        )
        .unwrap();
        let marker_b = luna_core::marker::Marker::new("db", "B");
        let conn_b = crate::drives::drive_db::create(
            &b,
            &marker_b,
            &luna_core::marker::pick_prefix(&b).unwrap(),
        )
        .unwrap();
        replace_dir(
            &conn_a,
            "da",
            "",
            1,
            &[entry("budget notes.txt", "file", false)],
        )
        .unwrap();
        replace_dir(&conn_b, "db", "", 1, &[entry("budget", "dir", false)]).unwrap();
        drop((conn_a, conn_b));
        let drives = [
            DriveRef {
                id: "da".into(),
                mount: a,
            },
            DriveRef {
                id: "db".into(),
                mount: b,
            },
        ];
        let (got, _) = search_all(&drives, &Query::new("budget"), KindFilter::All).unwrap();
        let order: Vec<(&str, &str)> = got
            .iter()
            .map(|c| (c.hit.drive_id.as_str(), c.hit.name.as_str()))
            .collect();
        assert_eq!(order, [("db", "budget"), ("da", "budget notes.txt")]);
    }

    #[test]
    fn candidates_sort_by_rank_then_lowercased_name_folder_and_drive() {
        let make = |drive: &str, parent: &str, name: &str, tier: Tier| Candidate {
            hit: SearchHit {
                drive_id: drive.into(),
                parent: parent.into(),
                name: name.into(),
                kind: "file".into(),
                size: 0,
                modified: 0,
                container: None,
                message_id: None,
                subject: None,
                match_detail: None,
            },
            rank: Rank {
                tier,
                score: 0,
                typos: 0,
                file: 1,
                len: 6,
            },
            doc: None,
            passage: None,
        };
        let mut got = vec![
            make("d2", "b", "Report", Tier::Prefix),
            make("d1", "b", "report", Tier::Prefix),
            make("d1", "a", "rÉport", Tier::Prefix),
            make("d1", "a", "REPORT", Tier::Substring),
            make("d1", "a", "Rapport", Tier::Prefix),
            make("d1", "c", "report", Tier::Exact),
        ];
        let mut want = got.clone();
        want.sort_by_cached_key(|c| {
            (
                c.rank.clone(),
                c.hit.name.to_lowercase(),
                c.hit.parent.clone(),
                c.hit.drive_id.clone(),
            )
        });
        sort_candidates(&mut got);
        let key = |c: &Candidate| {
            (
                c.hit.drive_id.clone(),
                c.hit.parent.clone(),
                c.hit.name.clone(),
            )
        };
        assert_eq!(
            got.iter().map(key).collect::<Vec<_>>(),
            want.iter().map(key).collect::<Vec<_>>()
        );
    }

    #[test]
    fn a_search_reuses_the_drive_connection_until_the_file_changes() {
        let dir = tempfile::tempdir().unwrap();
        drop(drive_conn(dir.path()));
        let mark = |conn: &Connection| {
            conn.execute_batch("CREATE TEMP TABLE IF NOT EXISTS pool_mark (x)")
                .unwrap();
        };
        let marked = |conn: &Connection| {
            conn.query_row(
                "SELECT count(*) FROM temp.sqlite_master WHERE name = 'pool_mark'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
                == 1
        };
        let first = pool::open(dir.path()).unwrap();
        mark(&first);
        drop(first);
        let again = pool::open(dir.path()).unwrap();
        assert!(marked(&again), "the idle connection is reused");
        // Two at once: the second is a fresh connection.
        let other = pool::open(dir.path()).unwrap();
        assert!(!marked(&other));
        drop((again, other));

        // The same name on a replaced file (a reformatted drive) is not reused.
        let db = crate::drives::drive_db::find_db_file(dir.path()).unwrap();
        let copy = db.with_extension("copy");
        std::fs::copy(&db, &copy).unwrap();
        std::fs::rename(&copy, &db).unwrap();
        let fresh = pool::open(dir.path()).unwrap();
        assert!(!marked(&fresh));
    }

    #[test]
    #[ignore = "benchmark; run with cargo test --release -- --ignored search_benchmark --nocapture"]
    fn search_benchmark_300k_entries() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = drive_conn(dir.path());
        let words = [
            "report", "invoice", "holiday", "photos", "budget", "passport", "resume", "lease",
            "taxes", "backup", "project", "notes", "draft", "final", "scan", "receipt",
        ];
        conn.execute_batch("BEGIN").unwrap();
        {
            let mut stmt = conn
                .prepare(
                    "INSERT INTO index_entries (drive_id, parent, name, kind, size, modified, hidden)
                     VALUES ('d1', ?1, ?2, ?3, 1, 1, 0)",
                )
                .unwrap();
            for d in 0..30_000u32 {
                let parent = format!(
                    "{}/{}/dir {d}",
                    words[(d % 16) as usize],
                    words[((d / 16) % 16) as usize]
                );
                stmt.execute(params![
                    parent,
                    format!("{} folder {d}", words[(d % 7) as usize]),
                    "dir"
                ])
                .unwrap();
                for f in 0..9u32 {
                    let name = format!(
                        "{} {} {d}-{f}.pdf",
                        words[((d + f) % 16) as usize],
                        words[((d * 3 + f) % 16) as usize]
                    );
                    stmt.execute(params![parent, name, "file"]).unwrap();
                }
            }
        }
        conn.execute_batch("COMMIT").unwrap();
        for q in [
            "passport",
            "pasport 2024",
            "invoice holiday",
            "re",
            "zzzzqq",
            "taxes final 77",
        ] {
            let start = std::time::Instant::now();
            let got = search_drive(&mut conn, "d1", &Query::new(q), KindFilter::All).unwrap();
            println!("{q:>16}: {:>4} hits in {:?}", got.len(), start.elapsed());
        }
    }

    #[test]
    fn mail_in_a_backup_is_found_by_subject_and_sender() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        std::fs::create_dir_all(&root).unwrap();
        let conn = drive_conn(&root);
        replace_dir(
            &conn,
            "d1",
            "",
            1,
            &[entry("Fastmail.lunamailbak", "file", false)],
        )
        .unwrap();
        drop(conn);
        mail_backup(&root.join("Fastmail.lunamailbak"));
        let drives = [DriveRef {
            id: "d1".into(),
            mount: root,
        }];
        let search = |q: &str, kind: KindFilter| {
            let (hits, incomplete) =
                search_all_with(&drives, &Query::new(q), kind, false, |_| false).unwrap();
            assert!(!incomplete);
            hits
        };

        let by_subject = search("kitchen quote", KindFilter::All);
        assert_eq!(by_subject.len(), 1, "{by_subject:?}");
        let hit = &by_subject[0].hit;
        assert_eq!(hit.kind, "message");
        assert_eq!(hit.match_detail, Some("subject"));
        assert_eq!(hit.parent, "Fastmail.lunamailbak/Inbox");
        assert_eq!(hit.name, "1");
        assert_eq!(hit.modified, 1_764_229_000);
        assert_eq!(hit.container.as_deref(), Some("Fastmail.lunamailbak"));
        assert_eq!(hit.message_id, Some(1));
        assert_eq!(hit.subject.as_deref(), Some("Kitchen quote and timeline"));

        let by_sender = search("maria chen", KindFilter::All);
        assert_eq!(by_sender.len(), 1, "{by_sender:?}");
        assert_eq!(by_sender[0].hit.name, "1");
        assert_eq!(by_sender[0].hit.match_detail, Some("person"));

        assert!(search("kitchen", KindFilter::Folders).is_empty());
        assert!(search("zebra", KindFilter::All).is_empty());
    }

    #[test]
    fn mail_matches_in_one_thread_show_the_newest_first() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        std::fs::create_dir_all(&root).unwrap();
        let conn = drive_conn(&root);
        replace_dir(
            &conn,
            "d1",
            "",
            1,
            &[entry("Fastmail.lunamailbak", "file", false)],
        )
        .unwrap();
        drop(conn);
        let path = root.join("Fastmail.lunamailbak");
        mail_backup(&path);
        // A reply with the same subject and people, a year later.
        add_mail(
            &path,
            "Re: Kitchen quote and timeline",
            "Maria Chen",
            "maria@chenbuilds.example",
            1_795_669_000,
        );
        let drives = [DriveRef {
            id: "d1".into(),
            mount: root,
        }];
        let (hits, _) = search_all_with(
            &drives,
            &Query::new("kitchen quote"),
            KindFilter::All,
            false,
            |_| false,
        )
        .unwrap();
        let dates: Vec<i64> = hits.iter().map(|c| c.hit.modified).collect();
        assert_eq!(dates, [1_795_669_000, 1_764_229_000], "{hits:?}");
    }

    #[test]
    fn an_unreadable_backup_does_not_stop_the_search() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        std::fs::create_dir_all(&root).unwrap();
        let conn = drive_conn(&root);
        replace_dir(
            &conn,
            "d1",
            "",
            1,
            &[
                entry("Broken.lunamailbak", "file", false),
                entry("budget notes.txt", "file", false),
            ],
        )
        .unwrap();
        drop(conn);
        std::fs::write(root.join("Broken.lunamailbak"), b"not a database").unwrap();
        let drives = [DriveRef {
            id: "d1".into(),
            mount: root,
        }];
        let (hits, incomplete) = search_all_with(
            &drives,
            &Query::new("budget"),
            KindFilter::All,
            false,
            |_| false,
        )
        .unwrap();
        assert!(!incomplete);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].hit.name, "budget notes.txt");
    }

    #[test]
    fn only_a_message_path_gets_the_message_kind() {
        let hit = |parent: &str, name: &str, kind: &str| {
            let mut hit = SearchHit {
                drive_id: "d1".into(),
                parent: parent.into(),
                name: name.into(),
                kind: kind.into(),
                size: 1,
                modified: 1,
                container: None,
                message_id: None,
                subject: None,
                match_detail: None,
            };
            mark_mail_kind(&mut hit);
            hit.kind
        };
        assert_eq!(hit("Fastmail.lunamailbak/Inbox", "981", "file"), "message");
        assert_eq!(
            hit("Fastmail.lunamailbak/Inbox/981", "quote.pdf", "file"),
            "file"
        );
        assert_eq!(
            hit("Fastmail.lunamailbak/Inbox/981", "123", "file"),
            "file",
            "an attachment named like a message stays a file"
        );
        assert_eq!(hit("Fastmail.lunamailbak", "Inbox", "dir"), "dir");
        assert_eq!(hit("docs", "notes.txt", "file"), "file");
    }

    #[test]
    fn a_subject_match_ranks_before_a_sender_only_match() {
        let query = Query::new("maria");
        let (subject, _) = mail_rank(
            &query,
            &message_at("Maria's kitchen", "Sam", "sam@example.com", 1_764_229_000),
        )
        .unwrap();
        let (sender, _) = mail_rank(
            &query,
            &message_at("Lease renewal", "Maria", "maria@example.com", 1_764_229_000),
        )
        .unwrap();
        assert_eq!(subject.tier, Tier::Prefix);
        assert_eq!(sender.tier, Tier::Prefix);
        assert!(subject < sender, "a subject match comes first");
    }

    #[test]
    fn mail_rank_reports_whether_the_subject_or_a_person_matched() {
        let query = Query::new("maria");
        let (_, subject) = mail_rank(
            &query,
            &message_at("Maria's kitchen", "Sam", "sam@example.com", 1_764_229_000),
        )
        .unwrap();
        let (_, person) = mail_rank(
            &query,
            &message_at("Lease renewal", "Maria", "maria@example.com", 1_764_229_000),
        )
        .unwrap();
        assert_eq!(subject, "subject");
        assert_eq!(person, "person");
    }

    #[test]
    fn newer_mail_in_a_thread_ranks_first() {
        let query = Query::new("kitchen quote");
        let (newer, _) = mail_rank(
            &query,
            &message_at(
                "Re: Kitchen quote and timeline",
                "Maria",
                "maria@example.com",
                1_795_669_000,
            ),
        )
        .unwrap();
        let (older, _) = mail_rank(
            &query,
            &message_at(
                "Kitchen quote and timeline",
                "Maria",
                "maria@example.com",
                1_764_229_000,
            ),
        )
        .unwrap();
        assert_eq!(
            newer.tier, older.tier,
            "the reply mark is not part of the name"
        );
        assert!(newer < older);
    }

    fn message_at(subject: &str, from_name: &str, from_addr: &str, date: i64) -> StoredMessage {
        StoredMessage {
            id: 1,
            thread: "t".into(),
            message_id: "m@example.com".into(),
            subject: subject.into(),
            snippet: String::new(),
            from: crate::mailbak::store::Person {
                name: from_name.into(),
                addr: from_addr.into(),
            },
            to: Vec::new(),
            cc: Vec::new(),
            date,
            folder: "Inbox".into(),
            flags: 0,
            size: 100,
            has_attachments: false,
            list_id: String::new(),
            list_unsubscribe: String::new(),
            left_folder_at: None,
            pending_delete: false,
            attachments: Vec::new(),
            thread_ids: vec![1],
        }
    }

    /// Write a backup with two messages: one from Maria about the kitchen
    /// quote, and one from the landlord about the lease.
    fn mail_backup(path: &std::path::Path) {
        let mut store = Store::open(path).unwrap();
        store.upsert_folder("Inbox", "inbox", 1).unwrap();
        drop(store);
        add_mail(
            path,
            "Kitchen quote and timeline",
            "Maria Chen",
            "maria@chenbuilds.example",
            1_764_229_000,
        );
        add_mail(
            path,
            "Lease renewal",
            "Landlord",
            "landlord@example.com",
            1_700_000_000,
        );
    }

    fn add_mail(
        path: &std::path::Path,
        subject: &str,
        from_name: &str,
        from_addr: &str,
        date: i64,
    ) {
        let mut store = Store::open(path).unwrap();
        let folder = store
            .folder("Inbox")
            .unwrap()
            .expect("the folder was created")
            .id;
        let raw = format!(
            "From: {from_name} <{from_addr}>\r\nTo: Sam <sam@example.com>\r\nSubject: {subject}\r\nMessage-ID: <{date}@example.com>\r\n\r\nHello.\r\n"
        );
        let parsed = crate::mailbak::mime::parse(raw.as_bytes());
        let uid = store.folder_messages("Inbox").unwrap().len() as u32 + 1;
        store
            .insert_message(&crate::mailbak::store::NewMessage {
                folder_id: folder,
                uid,
                message_id: parsed.headers.message_id.clone(),
                thread_key: parsed.thread_key.clone(),
                date,
                from_name: parsed.headers.from_name.clone(),
                from_addr: parsed.headers.from_addr.clone(),
                to: Vec::new(),
                cc: Vec::new(),
                subject: parsed.headers.subject.clone(),
                snippet: crate::mailbak::mime::snippet(&parsed),
                flags: 0,
                size: raw.len() as i64,
                has_attachments: false,
                list_id: String::new(),
                list_unsubscribe: String::new(),
                raw_zstd: crate::mailbak::mime::compress(raw.as_bytes()),
                attachments: Vec::new(),
                events: Vec::new(),
            })
            .unwrap();
    }
}

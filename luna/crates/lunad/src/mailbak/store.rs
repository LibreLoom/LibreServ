// Owned by task B1.
//! The data layer of one email backup file.
//!
//! [`Store`] is the only module that writes SQL against the schema in
//! [`crate::mailbak::schema`]. Sync inserts messages and refreshes flags, the
//! API reads the views from here, and Save commits staged deletes through the
//! same type, so every query lives beside the tables it reads.
//!
//! Two connection rules shape the type:
//!
//! - Readers open through [`Store::open_readonly`], so a list or a message view
//!   never changes the file and never creates it.
//! - Writers open through [`Store::open`] and commit in short transactions.
//!   [`Store::insert_messages`] cuts a sync batch into pieces of 200; every
//!   other write is one statement or a small transaction. With the rollback
//!   journal the file uses, a reader sees either side of a batch, never a torn
//!   one.
//!
//! A message row keeps only what lists sort and scan by. The whole raw message
//! is `raw_zstd`, and [`crate::mailbak::mime`] rebuilds its text, HTML and
//! attachment bytes from that blob; this module hands out the compressed bytes
//! and the attachment index.
//!
//! Folder names, people and lists are stored as compact JSON columns
//! (`to_json`, `cc_json`) because SQLite has no array type and the header
//! parser already works with a list of names and addresses.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use rusqlite::types::Value;
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use serde::{Deserialize, Serialize};

use crate::db::now_unix;
use crate::mailbak::errors::MailbakError;
use crate::mailbak::schema;

/// Bit 1 of `messages.flags`: the server says the message has been read.
pub const FLAG_SEEN: u8 = 1;
/// Bit 2 of `messages.flags`: the message carries the flagged/starred flag.
pub const FLAG_FLAGGED: u8 = 2;
/// Bit 4 of `messages.flags`: the message has been answered.
pub const FLAG_ANSWERED: u8 = 4;

/// Messages per write transaction. A batch this small keeps the rollback
/// journal short, so a reader on another connection waits for milliseconds.
const INSERT_BATCH: usize = 200;

/// The contract's page ceiling. A caller asking for more still gets this many.
const MAX_PAGE: i64 = 200;

/// Read budgets for an uploaded or copied `.lunamailbak`. A real mailbox stays
/// far below these; a crafted database that defines views or compact rows
/// cannot make one index pass read without end.
pub const MAX_FOLDERS: usize = 10_000;
/// Messages listed in one virtual folder. The content indexer still reads
/// every message over passes; this bounds a single folder listing.
pub const MAX_FOLDER_MESSAGES: usize = 200_000;
/// Attachment rows one message may carry.
pub const MAX_MESSAGE_ATTACHMENTS: usize = 10_000;
/// Messages one conversation may carry.
pub const MAX_THREAD_MESSAGES: usize = 10_000;
/// The compressed bytes one stored message may hold. Real sync caps a literal
/// at 64 MiB; the margin covers zstd framing, while a crafted multi-gigabyte
/// blob is refused before it is loaded into memory.
pub const MAX_STORED_MESSAGE_BYTES: u64 = 65 * 1024 * 1024;

/// The refusal for a backup above one of the limits above. The detail stays
/// in the log; the indexers defer the work to a later pass.
fn over_budget(kind: &str) -> MailbakError {
    tracing::debug!(kind, "email backup reached a read budget");
    MailbakError::OverBudget
}

const DEFAULT_CONVERSATIONS: i64 = 50;
const DEFAULT_ATTACHMENTS: i64 = 60;
const DEFAULT_LEFT: i64 = 50;

/// The stored form of a person in a `to_json` or `cc_json` column.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Person {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub addr: String,
}

/// The settings card and the setup wizard's last step share this shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub folders: Vec<String>,
    pub schedule: String,
    pub paused: bool,
    pub index_search: bool,
    pub index_ocr: bool,
    pub index_photos: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            folders: Vec::new(),
            schedule: "1h".to_string(),
            paused: false,
            index_search: true,
            index_ocr: true,
            index_photos: true,
        }
    }
}

/// One folder with the numbers a list or a picker shows.
#[derive(Debug, Clone)]
pub struct Folder {
    pub id: i64,
    pub name: String,
    pub role: String,
    pub uidvalidity: u32,
    pub last_uid: u32,
    pub selected: bool,
    /// Messages on the server as last reported by `LIST` / `STATUS`.
    pub count: i64,
    /// Messages held in this file, including left-your-folders rows.
    pub held: i64,
    /// Held messages without the seen flag.
    pub unread: i64,
}

/// A message as sync hands it to [`Store::insert_messages`].
#[derive(Debug, Clone)]
pub struct NewMessage {
    pub folder_id: i64,
    pub uid: u32,
    pub message_id: String,
    pub thread_key: String,
    pub date: i64,
    pub from_name: String,
    pub from_addr: String,
    pub to: Vec<Person>,
    pub cc: Vec<Person>,
    pub subject: String,
    pub snippet: String,
    pub flags: u8,
    /// Raw bytes before compression, for the storage views.
    pub size: i64,
    pub has_attachments: bool,
    pub list_id: String,
    pub list_unsubscribe: String,
    pub raw_zstd: Vec<u8>,
    pub attachments: Vec<NewAttachment>,
    pub events: Vec<NewEvent>,
}

/// An attachment index row. The bytes stay inside the raw message blob.
#[derive(Debug, Clone)]
pub struct NewAttachment {
    pub part_path: String,
    pub name: String,
    pub mime: String,
    pub size: i64,
    pub blake3: String,
    pub inline: bool,
}

/// A calendar event parsed from an `.ics` part.
#[derive(Debug, Clone)]
pub struct NewEvent {
    pub title: String,
    pub starts: i64,
    pub ends: Option<i64>,
    pub all_day: bool,
    pub location: String,
}

/// One message header without attachments, for the container reader that
/// exposes a backup as virtual files.
#[derive(Debug, Clone, Serialize)]
pub struct MessageHeader {
    pub id: i64,
    pub folder: String,
    pub subject: String,
    pub from_name: String,
    pub from_addr: String,
    pub date: i64,
    pub size: i64,
    pub has_attachments: bool,
    pub left_folder_at: Option<i64>,
}

/// One message header plus its attachment index, without the raw blob.
#[derive(Debug, Clone)]
pub struct StoredMessage {
    pub id: i64,
    pub thread: String,
    pub message_id: String,
    pub subject: String,
    /// The stored two-line preview, so a search merge never decompresses the
    /// message again just for a snippet.
    pub snippet: String,
    pub from: Person,
    pub to: Vec<Person>,
    pub cc: Vec<Person>,
    pub date: i64,
    pub folder: String,
    pub flags: u8,
    pub size: i64,
    pub has_attachments: bool,
    pub list_id: String,
    pub list_unsubscribe: String,
    pub left_folder_at: Option<i64>,
    pub pending_delete: bool,
    pub attachments: Vec<StoredAttachment>,
    pub thread_ids: Vec<i64>,
}

/// An attachment row as the reader and download routes need it.
#[derive(Debug, Clone)]
pub struct StoredAttachment {
    pub id: i64,
    pub message_id: i64,
    pub part_path: String,
    pub name: String,
    pub mime: String,
    pub size: i64,
    pub blake3: String,
    pub inline: bool,
}

/// One conversation as `/conversations` returns it.
#[derive(Debug, Clone, Serialize)]
pub struct ConversationItem {
    pub id: i64,
    pub thread: String,
    pub subject: String,
    pub snippet: String,
    pub people: Vec<Person>,
    pub count: i64,
    pub date: i64,
    pub unread: bool,
    pub has_attachments: bool,
    pub folder: String,
    pub pending_delete: bool,
}

/// A page of conversations, grouped by `thread_key` unless `flat` is set.
#[derive(Debug, Clone, Serialize)]
pub struct ConversationPage {
    pub total: i64,
    pub items: Vec<ConversationItem>,
}

/// The filters `/conversations` accepts. Empty strings and year 0 mean "no
/// filter", matching an absent query parameter.
#[derive(Debug, Clone)]
pub struct ConversationQuery {
    pub folder: String,
    pub q: String,
    pub from: String,
    pub year: i64,
    pub flat: bool,
    pub offset: i64,
    pub limit: i64,
}

impl Default for ConversationQuery {
    fn default() -> Self {
        Self {
            folder: String::new(),
            q: String::new(),
            from: String::new(),
            year: 0,
            flat: false,
            offset: 0,
            limit: DEFAULT_CONVERSATIONS,
        }
    }
}

/// An attachment as `/attachments` returns it.
#[derive(Debug, Clone, Serialize)]
pub struct AttachmentItem {
    pub id: i64,
    pub name: String,
    pub mime: String,
    pub size: i64,
    pub message_id: i64,
    pub from_name: String,
    pub date: i64,
    pub has_thumb: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct AttachmentPage {
    pub total: i64,
    pub items: Vec<AttachmentItem>,
}

/// The filters `/attachments` accepts.
#[derive(Debug, Clone)]
pub struct AttachmentQuery {
    pub kind: String,
    pub from: String,
    pub year: i64,
    pub sort: String,
    pub offset: i64,
    pub limit: i64,
}

impl Default for AttachmentQuery {
    fn default() -> Self {
        Self {
            kind: "all".to_string(),
            from: String::new(),
            year: 0,
            sort: "newest".to_string(),
            offset: 0,
            limit: DEFAULT_ATTACHMENTS,
        }
    }
}

/// One address's mail, before merges combine addresses into a person.
#[derive(Debug, Clone, Serialize)]
pub struct PersonSummary {
    pub key: String,
    pub name: String,
    pub addrs: Vec<String>,
    pub count: i64,
    pub attachments: i64,
    pub first: i64,
    pub last: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct PersonYear {
    pub year: i64,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct PersonLink {
    pub key: String,
    pub name: String,
}

/// One person with the extra rows the detail card shows.
#[derive(Debug, Clone, Serialize)]
pub struct PersonDetail {
    pub key: String,
    pub name: String,
    pub addrs: Vec<String>,
    pub count: i64,
    pub attachments: i64,
    pub first: i64,
    pub last: i64,
    pub per_year: Vec<PersonYear>,
    pub often_with: Vec<PersonLink>,
}

/// One mailing list or repeat sender.
#[derive(Debug, Clone, Serialize)]
pub struct Subscription {
    pub key: String,
    pub name: String,
    pub addr: String,
    pub count: i64,
    pub bytes: i64,
    pub last: i64,
    pub unsubscribe_url: Option<String>,
    pub pending_delete: bool,
}

/// One `.ics` event with the subject of the mail that carried it.
#[derive(Debug, Clone, Serialize)]
pub struct EventRow {
    pub id: i64,
    pub title: String,
    pub starts: i64,
    pub ends: Option<i64>,
    pub all_day: bool,
    pub location: String,
    pub message_id: i64,
    pub source: String,
}

/// One row of the storage breakdown.
#[derive(Debug, Clone, Serialize)]
pub struct StorageRow {
    pub key: String,
    pub label: String,
    pub count: i64,
    pub bytes: i64,
    pub pending_delete: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct StoragePage {
    pub file_bytes: u64,
    pub reclaimable_bytes: u64,
    pub messages: i64,
    pub attachments: i64,
    pub rows: Vec<StorageRow>,
}

/// One message that no longer sits in its folder.
#[derive(Debug, Clone, Serialize)]
pub struct LeftItem {
    pub id: i64,
    pub from_name: String,
    pub from_addr: String,
    pub subject: String,
    pub folder: String,
    pub left_at: i64,
    pub pending_delete: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct LeftPage {
    pub total: i64,
    pub items: Vec<LeftItem>,
}

/// The filters `/left` accepts.
#[derive(Debug, Clone)]
pub struct LeftQuery {
    pub folder: String,
    pub year: i64,
    pub offset: i64,
    pub limit: i64,
}

impl Default for LeftQuery {
    fn default() -> Self {
        Self {
            folder: String::new(),
            year: 0,
            offset: 0,
            limit: DEFAULT_LEFT,
        }
    }
}

/// What Save would remove right now.
#[derive(Debug, Clone, Serialize)]
pub struct PendingDeletes {
    pub message_ids: Vec<i64>,
    pub count: i64,
    pub bytes: i64,
}

/// A staging or unstaging result. `added` counts ids the call put in the
/// staged set; it is 0 for an unstage.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct StageResult {
    pub added: i64,
    pub count: i64,
    pub bytes: i64,
}

/// The remaining staged set after an unstage.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct RemoveResult {
    pub count: i64,
    pub bytes: i64,
}

/// The three ways `/deletes` can name a group of messages.
#[derive(Debug, Clone)]
pub enum DeleteSelector {
    MessageIds(Vec<i64>),
    Sender(String),
    /// Messages that left their folder, optionally narrowed to one folder and
    /// one year so the staged set matches what the person is looking at.
    Left {
        folder: String,
        year: i64,
    },
}

/// What [`Store::mark_left`] changed in one folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LeftOutcome {
    pub marked: usize,
    pub cleared: usize,
}

/// The `/status` counts block.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Counts {
    pub messages: i64,
    pub attachments: i64,
    pub folders: i64,
    pub people: i64,
    pub left: i64,
    pub events: i64,
    /// Messages above the literal cap that sync could not back up.
    pub skipped: i64,
}

/// The one current problem `/status` shows, if any.
#[derive(Debug, Clone, Serialize)]
pub struct Problem {
    pub code: String,
    pub message: String,
}

/// The SQL contribution of every address a message mentions, for the people
/// views. Senders come from their columns; recipients from the JSON arrays.
const APPEARANCES: &str = r#"
WITH appearances(message_id, addr, name, date) AS (
    SELECT DISTINCT m.id, m.from_addr, m.from_name, m.date
      FROM messages m
     WHERE m.from_addr <> ''
    UNION
    SELECT DISTINCT m.id, json_extract(j.value, '$.addr'),
                    COALESCE(json_extract(j.value, '$.name'), ''), m.date
      FROM messages m, json_each(m.to_json) AS j
    UNION
    SELECT DISTINCT m.id, json_extract(j.value, '$.addr'),
                    COALESCE(json_extract(j.value, '$.name'), ''), m.date
      FROM messages m, json_each(m.cc_json) AS j
)"#;

/// One email backup file, open for reading or writing.
pub struct Store {
    conn: Connection,
    path: Option<PathBuf>,
    /// The file was created or its schema written when this store opened.
    fresh: bool,
    /// A write this connection made that `total_changes` does not count
    /// (an incremental vacuum).
    vacuumed: bool,
}

impl Store {
    /// Open the file for writing, creating its schema when the file is a new
    /// or zero-byte email backup.
    pub fn open(path: &Path) -> Result<Self, MailbakError> {
        let fresh = std::fs::metadata(path)
            .map(|m| m.len() == 0)
            .unwrap_or(true);
        let conn = schema::open(path)?;
        Ok(Self {
            conn,
            path: Some(path.to_path_buf()),
            fresh,
            vacuumed: false,
        })
    }

    /// Open the file for reading only. The connection still sees a complete
    /// snapshot between the writer's short transactions.
    pub fn open_readonly(path: &Path) -> Result<Self, MailbakError> {
        let conn = schema::open_readonly(path)?;
        Ok(Self {
            conn,
            path: Some(path.to_path_buf()),
            fresh: false,
            vacuumed: false,
        })
    }

    /// Wrap an already configured connection. Tests use this with an
    /// in-memory database; production code goes through [`Store::open`].
    pub fn from_connection(conn: Connection) -> Self {
        Self {
            conn,
            path: None,
            fresh: false,
            vacuumed: false,
        }
    }

    /// The file this store reads, if it came from disk.
    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    /// SQLite's count of rows this connection changed, for spotting whether
    /// a store was written to since a caller opened it.
    pub fn total_changes(&self) -> u64 {
        self.conn.total_changes()
    }

    /// Whether this store changed its file since `total_changes` was `before`:
    /// its schema was just created, rows changed, or a vacuum ran.
    pub fn wrote_since(&self, before: u64) -> bool {
        self.fresh || self.vacuumed || self.conn.total_changes() > before
    }

    // ── Meta and settings ──────────────────────────────────────────────────

    /// One `meta` value, or `None` when the key was never written.
    pub fn meta(&self, key: &str) -> Result<Option<String>, MailbakError> {
        Ok(self
            .conn
            .query_row(
                "SELECT value FROM meta WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()?)
    }

    /// Write one `meta` value.
    pub fn set_setting(&mut self, key: &str, value: &str) -> Result<(), MailbakError> {
        put_meta(&self.conn, key, value)?;
        Ok(())
    }

    /// Delete one `meta` value, when it is there.
    pub fn remove_meta(&mut self, key: &str) -> Result<(), MailbakError> {
        self.conn
            .execute("DELETE FROM meta WHERE key = ?1", params![key])?;
        Ok(())
    }

    /// Write several `meta` values in one transaction, for setup and for a
    /// credential replacement that must land whole.
    pub fn set_meta_many(&mut self, values: &[(&str, String)]) -> Result<(), MailbakError> {
        if values.is_empty() {
            return Ok(());
        }
        let tx = self.conn.transaction()?;
        for (key, value) in values {
            put_meta(&tx, key, value)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// The settings card's values.
    pub fn settings(&self) -> Result<Settings, MailbakError> {
        Ok(Settings {
            folders: self.selected_folder_names()?,
            schedule: self
                .meta("schedule")?
                .filter(|schedule| !schedule.is_empty())
                .unwrap_or_else(|| "1h".to_string()),
            paused: self.meta_bool("paused", false)?,
            index_search: self.meta_bool("index_search", true)?,
            index_ocr: self.meta_bool("index_ocr", true)?,
            index_photos: self.meta_bool("index_photos", true)?,
        })
    }

    /// Save the whole settings card. Folder selection is written to both the
    /// folder rows (which the counts read) and `folders_selected` (which setup
    /// and the registry carry).
    pub fn save_settings(&mut self, settings: &Settings) -> Result<(), MailbakError> {
        let folders = serde_json::to_string(&settings.folders).map_err(internal)?;
        let tx = self.conn.transaction()?;
        put_meta(&tx, "schedule", &settings.schedule)?;
        put_meta(&tx, "paused", if settings.paused { "1" } else { "0" })?;
        put_meta(
            &tx,
            "index_search",
            if settings.index_search { "1" } else { "0" },
        )?;
        put_meta(&tx, "index_ocr", if settings.index_ocr { "1" } else { "0" })?;
        put_meta(
            &tx,
            "index_photos",
            if settings.index_photos { "1" } else { "0" },
        )?;
        put_meta(&tx, "folders_selected", &folders)?;
        select_folders(&tx, &settings.folders)?;
        tx.commit()?;
        Ok(())
    }

    /// Select exactly `names`, clearing every other folder.
    pub fn set_selected_folders(&mut self, names: &[String]) -> Result<(), MailbakError> {
        let folders = serde_json::to_string(names).map_err(internal)?;
        let tx = self.conn.transaction()?;
        put_meta(&tx, "folders_selected", &folders)?;
        select_folders(&tx, names)?;
        tx.commit()?;
        Ok(())
    }

    /// `setup`, `ready`, `reconnect` or `paused`. A `needs_reconnect` problem
    /// wins over a pause, because the credential is gone either way, and a
    /// file without an address has not finished the wizard. The API or sync
    /// writes that problem after it checks the credential store.
    pub fn state(&self) -> Result<&'static str, MailbakError> {
        if self.meta("last_error_code")?.as_deref() == Some("needs_reconnect") {
            return Ok("reconnect");
        }
        if self.meta_bool("paused", false)? {
            return Ok("paused");
        }
        if self.meta("address")?.unwrap_or_default().trim().is_empty() {
            return Ok("setup");
        }
        Ok("ready")
    }

    /// The current problem, or `None` when the last sync ended cleanly.
    pub fn problem(&self) -> Result<Option<Problem>, MailbakError> {
        let code = self.meta("last_error_code")?.unwrap_or_default();
        if code.is_empty() {
            return Ok(None);
        }
        let message = self.meta("last_error_text")?.unwrap_or_default();
        Ok(Some(Problem { code, message }))
    }

    /// Record the problem `/status` should show. A credential-class error uses
    /// the `needs_reconnect` code, which also moves the state to reconnect.
    pub fn set_problem(&mut self, code: &str, message: &str) -> Result<(), MailbakError> {
        let tx = self.conn.transaction()?;
        put_meta(&tx, "last_error_code", code)?;
        put_meta(&tx, "last_error_text", message)?;
        tx.commit()?;
        Ok(())
    }

    /// Clear the problem after a clean sync or a new credential.
    pub fn clear_problem(&mut self) -> Result<(), MailbakError> {
        self.conn.execute(
            "DELETE FROM meta WHERE key IN ('last_error_code', 'last_error_text')",
            [],
        )?;
        Ok(())
    }

    /// When the last finished sync ran, in unix seconds.
    pub fn last_sync_at(&self) -> Result<Option<i64>, MailbakError> {
        Ok(self
            .meta("last_sync_at")?
            .and_then(|value| value.parse::<i64>().ok()))
    }

    pub fn set_last_sync_at(&mut self, at: i64) -> Result<(), MailbakError> {
        self.set_setting("last_sync_at", &at.to_string())
    }

    /// The address the account signs in with, which the people views leave out
    /// of a conversation's participant list.
    pub fn address(&self) -> Result<String, MailbakError> {
        Ok(self.meta("address")?.unwrap_or_default())
    }

    /// The counts block in `/status`.
    pub fn counts(&self) -> Result<Counts, MailbakError> {
        Ok(Counts {
            messages: self.count("SELECT COUNT(*) FROM messages")?,
            attachments: self.count("SELECT COUNT(*) FROM attachments")?,
            folders: self.count("SELECT COUNT(*) FROM folders")?,
            people: self.people_count()?,
            left: self.count("SELECT COUNT(*) FROM messages WHERE left_folder_at IS NOT NULL")?,
            events: self.count("SELECT COUNT(*) FROM events")?,
            skipped: self.count("SELECT COUNT(*) FROM skipped_large")?,
        })
    }

    fn count(&self, sql: &str) -> Result<i64, MailbakError> {
        Ok(self.conn.query_row(sql, [], |row| row.get(0))?)
    }

    fn meta_bool(&self, key: &str, default: bool) -> Result<bool, MailbakError> {
        Ok(match self.meta(key)?.as_deref() {
            Some("1") | Some("true") | Some("yes") => true,
            Some("0") | Some("false") | Some("no") => false,
            _ => default,
        })
    }

    fn selected_folder_names(&self) -> Result<Vec<String>, MailbakError> {
        let mut stmt = self
            .conn
            .prepare("SELECT name FROM folders WHERE selected <> 0 ORDER BY id")?;
        let names = stmt
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        if !names.is_empty() {
            return Ok(names);
        }
        // C4 may save the wizard's list before it inserts the folder rows;
        // the meta copy keeps that choice readable until the first sync.
        let Some(raw) = self.meta("folders_selected")? else {
            return Ok(names);
        };
        Ok(serde_json::from_str(&raw).unwrap_or_default())
    }

    // ── Folders ────────────────────────────────────────────────────────────

    /// Every folder on the account, selected or not, with its held and unread
    /// counts.
    pub fn folders(&self) -> Result<Vec<Folder>, MailbakError> {
        let folders = self.query_folders("", &[], MAX_FOLDERS + 1)?;
        if folders.len() > MAX_FOLDERS {
            return Err(over_budget("folder"));
        }
        Ok(folders)
    }

    /// One folder by its server name.
    pub fn folder(&self, name: &str) -> Result<Option<Folder>, MailbakError> {
        Ok(self
            .query_folders("WHERE f.name = ?1", &[Value::Text(name.to_string())], 1)?
            .into_iter()
            .next())
    }

    fn query_folders(
        &self,
        filter: &str,
        binds: &[Value],
        limit: usize,
    ) -> Result<Vec<Folder>, MailbakError> {
        let sql = format!(
            "SELECT f.id, f.name, f.role, f.uidvalidity, f.last_uid, f.selected,
                    f.server_count, COUNT(m.id),
                    COALESCE(SUM(CASE WHEN m.id IS NOT NULL AND (m.flags & 1) = 0
                                      THEN 1 ELSE 0 END), 0)
               FROM folders f
               LEFT JOIN messages m
                 ON m.folder_id = f.id AND m.left_folder_at IS NULL
               {filter}
              GROUP BY f.id
              ORDER BY f.id
              LIMIT {limit}"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(binds.iter()), |row| {
            Ok(Folder {
                id: row.get(0)?,
                name: row.get(1)?,
                role: row.get(2)?,
                uidvalidity: row.get::<_, i64>(3)? as u32,
                last_uid: row.get::<_, i64>(4)? as u32,
                selected: row.get::<_, i64>(5)? != 0,
                count: row.get(6)?,
                held: row.get(7)?,
                unread: row.get(8)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Insert or update a folder from `LIST`. A generic role never overwrites a
    /// special-use role the server reported on an earlier run.
    pub fn upsert_folder(
        &mut self,
        name: &str,
        role: &str,
        count: i64,
    ) -> Result<i64, MailbakError> {
        let role = if role.trim().is_empty() {
            "other"
        } else {
            role
        };
        Ok(self.conn.query_row(
            "INSERT INTO folders (name, role, server_count) VALUES (?1, ?2, ?3)
             ON CONFLICT(name) DO UPDATE SET
                 role = CASE WHEN excluded.role = 'other'
                             THEN folders.role ELSE excluded.role END,
                 server_count = excluded.server_count
             RETURNING id",
            params![name, role, count],
            |row| row.get(0),
        )?)
    }

    /// Record a folder's `UIDVALIDITY`. A change means the server renumbered
    /// the folder, so `last_uid` restarts and sync re-matches by Message-ID.
    /// Returns whether the value changed.
    pub fn set_folder_uidvalidity(
        &mut self,
        folder_id: i64,
        uidvalidity: u32,
    ) -> Result<bool, MailbakError> {
        let current: Option<i64> = self
            .conn
            .query_row(
                "SELECT uidvalidity FROM folders WHERE id = ?1",
                params![folder_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(current) = current else {
            return Ok(false);
        };
        if current == i64::from(uidvalidity) {
            return Ok(false);
        }
        self.conn.execute(
            "UPDATE folders SET uidvalidity = ?2, last_uid = 0 WHERE id = ?1",
            params![folder_id, uidvalidity],
        )?;
        Ok(true)
    }

    /// Move a folder's sync mark forward. The mark never moves backwards: a
    /// server that lost its newest messages must not trigger a fresh download,
    /// and an out-of-order answer cannot walk it back over stored mail.
    pub fn set_last_uid(&mut self, folder_id: i64, uid: u32) -> Result<(), MailbakError> {
        self.conn.execute(
            "UPDATE folders SET last_uid = ?2 WHERE id = ?1 AND last_uid < ?2",
            params![folder_id, i64::from(uid)],
        )?;
        Ok(())
    }

    pub fn set_folder_selected(
        &mut self,
        folder_id: i64,
        selected: bool,
    ) -> Result<(), MailbakError> {
        self.conn.execute(
            "UPDATE folders SET selected = ?2 WHERE id = ?1",
            params![folder_id, if selected { 1 } else { 0 }],
        )?;
        Ok(())
    }

    // ── Messages written by sync ───────────────────────────────────────────

    /// Insert one message, attachments and events in one transaction. A
    /// tombstoned message is skipped; a `(folder, uid)` already present keeps
    /// its row and its id.
    pub fn insert_message(&mut self, message: &NewMessage) -> Result<Option<i64>, MailbakError> {
        Ok(self
            .insert_messages(std::slice::from_ref(message))?
            .pop()
            .flatten())
    }

    /// Insert messages in write transactions of at most [`INSERT_BATCH`].
    /// The returned id order matches `messages`; `None` means the row was
    /// tombstoned and never came back.
    pub fn insert_messages(
        &mut self,
        messages: &[NewMessage],
    ) -> Result<Vec<Option<i64>>, MailbakError> {
        let mut ids = Vec::with_capacity(messages.len());
        for batch in messages.chunks(INSERT_BATCH) {
            let tx = self.conn.transaction()?;
            for message in batch {
                ids.push(insert_one(&tx, message)?);
            }
            tx.commit()?;
        }
        Ok(ids)
    }

    /// Store one fetched group's messages, its skipped-large records and the
    /// folder's new sync mark in one transaction.
    ///
    /// Sync commits progress only together with the mail it covers, so Stop, a
    /// failure or a power cut resumes after the last stored group instead of
    /// downloading that group's bodies again.
    pub fn save_sync_batch(
        &mut self,
        folder_id: i64,
        messages: &[NewMessage],
        skipped: &[(u32, u64)],
        last_uid: u32,
        noticed_at: i64,
    ) -> Result<Vec<Option<i64>>, MailbakError> {
        let tx = self.conn.transaction()?;
        let mut ids = Vec::with_capacity(messages.len());
        for message in messages {
            ids.push(insert_one(&tx, message)?);
        }
        record_skipped_rows(&tx, folder_id, skipped, noticed_at)?;
        tx.execute(
            "UPDATE folders SET last_uid = ?2 WHERE id = ?1 AND last_uid < ?2",
            params![folder_id, i64::from(last_uid)],
        )?;
        tx.commit()?;
        Ok(ids)
    }

    /// Set one held message's flags by its IMAP identity. Returns whether the
    /// row exists.
    pub fn update_flags(
        &mut self,
        folder_id: i64,
        uid: u32,
        flags: u8,
    ) -> Result<bool, MailbakError> {
        let changed = self.conn.execute(
            "UPDATE messages SET flags = ?3 WHERE folder_id = ?1 AND uid = ?2",
            params![folder_id, uid, flags],
        )?;
        Ok(changed > 0)
    }

    /// Refresh flags for a batch of messages in short transactions.
    pub fn update_flags_bulk(&mut self, updates: &[(i64, u32, u8)]) -> Result<usize, MailbakError> {
        let mut changed = 0;
        for batch in updates.chunks(INSERT_BATCH) {
            let tx = self.conn.transaction()?;
            for (folder_id, uid, flags) in batch {
                changed += tx.execute(
                    "UPDATE messages SET flags = ?3 WHERE folder_id = ?1 AND uid = ?2",
                    params![folder_id, uid, flags],
                )?;
            }
            tx.commit()?;
        }
        Ok(changed)
    }

    /// Compare the UIDs the server still has with the ones held here. A held
    /// message whose UID is gone is marked left; one that reappears has the
    /// mark cleared. Nothing is ever deleted.
    pub fn mark_left(
        &mut self,
        folder_id: i64,
        uids_present: &[u32],
        at: i64,
    ) -> Result<LeftOutcome, MailbakError> {
        let present: Vec<i64> = uids_present.iter().map(|uid| i64::from(*uid)).collect();
        let present = serde_json::to_string(&present).map_err(internal)?;
        let tx = self.conn.transaction()?;
        let cleared = tx.execute(
            "UPDATE messages SET left_folder_at = NULL
              WHERE folder_id = ?1
                AND left_folder_at IS NOT NULL
                AND uid IN (SELECT value FROM json_each(?2))",
            params![folder_id, present],
        )?;
        let marked = tx.execute(
            "UPDATE messages SET left_folder_at = ?2
              WHERE folder_id = ?1
                AND left_folder_at IS NULL
                AND uid NOT IN (SELECT value FROM json_each(?3))",
            params![folder_id, at, present],
        )?;
        tx.commit()?;
        Ok(LeftOutcome { marked, cleared })
    }

    /// Whether a message identity was deleted from this backup. Sync checks
    /// this before fetching so a deleted message never returns.
    pub fn is_tombstoned(
        &self,
        folder_id: i64,
        uid: u32,
        message_id: &str,
    ) -> Result<bool, MailbakError> {
        is_tombstoned_conn(&self.conn, folder_id, uid, message_id)
    }

    // ── Mail ───────────────────────────────────────────────────────────────

    /// A page of conversations, newest first. Grouped mode collapses a
    /// `thread_key` into one item; `flat` returns one item per message.
    pub fn conversations(
        &self,
        query: &ConversationQuery,
    ) -> Result<ConversationPage, MailbakError> {
        let owner = self.address()?;
        let mut where_sql = String::from("m.left_folder_at IS NULL");
        let mut values: Vec<Value> = Vec::new();

        if !query.folder.trim().is_empty() {
            let Some(folder_id) = self.folder_id(query.folder.trim())? else {
                return Ok(ConversationPage {
                    total: 0,
                    items: Vec::new(),
                });
            };
            where_sql.push_str(" AND m.folder_id = ?");
            values.push(Value::Integer(folder_id));
        }
        if let Some((start, end)) = year_bounds_of(query.year) {
            where_sql.push_str(" AND m.date >= ? AND m.date < ?");
            values.push(Value::Integer(start));
            values.push(Value::Integer(end));
        }
        if !query.from.trim().is_empty() {
            where_sql.push_str(
                " AND (m.from_name LIKE ? ESCAPE '\\' OR m.from_addr LIKE ? ESCAPE '\\')",
            );
            let term = like_contains(query.from.trim());
            values.push(Value::Text(term.clone()));
            values.push(Value::Text(term));
        }
        for word in query.q.split_whitespace() {
            where_sql.push_str(
                " AND (m.subject LIKE ? ESCAPE '\\'
                    OR m.snippet LIKE ? ESCAPE '\\'
                    OR m.from_name LIKE ? ESCAPE '\\'
                    OR m.from_addr LIKE ? ESCAPE '\\')",
            );
            let term = like_contains(word);
            for _ in 0..4 {
                values.push(Value::Text(term.clone()));
            }
        }

        let limit = page_limit(query.limit, DEFAULT_CONVERSATIONS);
        let offset = query.offset.max(0);

        if query.flat {
            let total = self.count_with(
                &format!("SELECT COUNT(*) FROM messages m WHERE {where_sql}"),
                &values,
            )?;
            let mut page_values = values;
            page_values.push(Value::Integer(limit));
            page_values.push(Value::Integer(offset));
            let sql = format!(
                "SELECT {CONVERSATION_COLUMNS}
                   FROM messages m JOIN folders f ON f.id = m.folder_id
                  WHERE {where_sql}
                  ORDER BY m.date DESC, m.id DESC
                  LIMIT ? OFFSET ?"
            );
            let rows = self.conversation_rows(&sql, &page_values)?;
            let items = rows
                .into_iter()
                .map(|row| conversation_item(vec![row], &owner))
                .collect();
            return Ok(ConversationPage { total, items });
        }

        let total = self.count_with(
            &format!("SELECT COUNT(DISTINCT m.thread_key) FROM messages m WHERE {where_sql}"),
            &values,
        )?;
        let mut page_values = values.clone();
        page_values.push(Value::Integer(limit));
        page_values.push(Value::Integer(offset));
        let sql = format!(
            "SELECT m.thread_key, MAX(m.date) AS newest
               FROM messages m
              WHERE {where_sql}
              GROUP BY m.thread_key
              ORDER BY newest DESC
              LIMIT ? OFFSET ?"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let threads = stmt
            .query_map(params_from_iter(page_values.iter()), |row| {
                row.get::<_, String>(0)
            })?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        if threads.is_empty() {
            return Ok(ConversationPage {
                total,
                items: Vec::new(),
            });
        }

        let mut detail_values = values;
        let placeholders = vec!["?"; threads.len()].join(",");
        for thread in &threads {
            detail_values.push(Value::Text(thread.clone()));
        }
        let sql = format!(
            "SELECT {CONVERSATION_COLUMNS}
               FROM messages m JOIN folders f ON f.id = m.folder_id
              WHERE {where_sql} AND m.thread_key IN ({placeholders})
              ORDER BY m.date DESC, m.id DESC"
        );
        let rows = self.conversation_rows(&sql, &detail_values)?;
        let mut by_thread: HashMap<String, Vec<ConversationRow>> = HashMap::new();
        for row in rows {
            by_thread.entry(row.thread.clone()).or_default().push(row);
        }
        let mut items = Vec::with_capacity(threads.len());
        for thread in threads {
            if let Some(mut rows) = by_thread.remove(&thread) {
                rows.sort_by(|a, b| b.date.cmp(&a.date).then_with(|| b.id.cmp(&a.id)));
                items.push(conversation_item(rows, &owner));
            }
        }
        Ok(ConversationPage { total, items })
    }

    fn count_with(&self, sql: &str, values: &[Value]) -> Result<i64, MailbakError> {
        Ok(self
            .conn
            .query_row(sql, params_from_iter(values.iter()), |row| row.get(0))?)
    }

    fn conversation_rows(
        &self,
        sql: &str,
        values: &[Value],
    ) -> Result<Vec<ConversationRow>, MailbakError> {
        let mut stmt = self.conn.prepare(sql)?;
        let rows = stmt.query_map(params_from_iter(values.iter()), |row| {
            Ok(ConversationRow {
                id: row.get(0)?,
                thread: row.get(1)?,
                subject: row.get(2)?,
                snippet: row.get(3)?,
                date: row.get(4)?,
                from: Person {
                    name: row.get(5)?,
                    addr: row.get(6)?,
                },
                to: people_from_json(row.get(7)?),
                cc: people_from_json(row.get(8)?),
                flags: row.get::<_, i64>(9)? as u8,
                has_attachments: row.get::<_, i64>(10)? != 0,
                folder: row.get(11)?,
                pending_delete: row.get::<_, i64>(12)? != 0,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// One message's headers, attachment index and thread siblings. The body
    /// comes from [`Store::raw_message`] and the MIME parser.
    pub fn message(&self, id: i64) -> Result<Option<StoredMessage>, MailbakError> {
        let row = self
            .conn
            .query_row(
                "SELECT m.id, m.thread_key, m.message_id, m.subject,
                        m.from_name, m.from_addr, m.to_json, m.cc_json, m.date,
                        f.name, m.flags, m.size, m.has_attachments, m.list_id,
                        m.list_unsubscribe, m.left_folder_at,
                        EXISTS (SELECT 1 FROM pending_deletes p
                                 WHERE p.message_id = m.id),
                        m.snippet
                   FROM messages m JOIN folders f ON f.id = m.folder_id
                  WHERE m.id = ?1",
                params![id],
                |row| {
                    Ok(StoredMessage {
                        id: row.get(0)?,
                        thread: row.get(1)?,
                        message_id: row.get(2)?,
                        subject: row.get(3)?,
                        snippet: row.get(17)?,
                        from: Person {
                            name: row.get(4)?,
                            addr: row.get(5)?,
                        },
                        to: people_from_json(row.get(6)?),
                        cc: people_from_json(row.get(7)?),
                        date: row.get(8)?,
                        folder: row.get(9)?,
                        flags: row.get::<_, i64>(10)? as u8,
                        size: row.get(11)?,
                        has_attachments: row.get::<_, i64>(12)? != 0,
                        list_id: row.get(13)?,
                        list_unsubscribe: row.get(14)?,
                        left_folder_at: row.get(15)?,
                        pending_delete: row.get::<_, i64>(16)? != 0,
                        attachments: Vec::new(),
                        thread_ids: Vec::new(),
                    })
                },
            )
            .optional()?;
        let Some(mut message) = row else {
            return Ok(None);
        };
        message.attachments = self.attachments_of(message.id)?;
        message.thread_ids = self.thread_ids(&message.thread)?;
        Ok(Some(message))
    }

    /// The compressed raw message, for the raw download and the MIME parser.
    pub fn raw_message(&self, id: i64) -> Result<Option<Vec<u8>>, MailbakError> {
        let len = self
            .conn
            .query_row(
                "SELECT length(raw_zstd) FROM messages WHERE id = ?1",
                params![id],
                |row| row.get::<_, i64>(0),
            )
            .optional()?;
        let Some(len) = len else {
            return Ok(None);
        };
        if len < 0 || len as u64 > MAX_STORED_MESSAGE_BYTES {
            return Err(over_budget("stored message"));
        }
        Ok(Some(self.conn.query_row(
            "SELECT raw_zstd FROM messages WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )?))
    }

    /// Remember messages sync could not download because they are above the
    /// literal cap. Sync moves past their UIDs, so this is the record that they
    /// are missing. A UID seen again keeps one row.
    pub fn record_skipped(
        &mut self,
        folder_id: i64,
        items: &[(u32, u64)],
        at: i64,
    ) -> Result<(), MailbakError> {
        let tx = self.conn.transaction()?;
        record_skipped_rows(&tx, folder_id, items, at)?;
        tx.commit()?;
        Ok(())
    }

    /// The UIDs held for one folder, ascending. Only the UID column is read.
    pub fn folder_uids(&self, folder: &str) -> Result<Vec<u32>, MailbakError> {
        let mut stmt = self.conn.prepare(
            "SELECT m.uid FROM messages m JOIN folders f ON f.id = m.folder_id
              WHERE f.name = ?1 ORDER BY m.uid",
        )?;
        let rows = stmt.query_map(params![folder], |row| row.get::<_, i64>(0))?;
        let mut uids = Vec::new();
        for row in rows {
            if let Ok(uid) = u32::try_from(row?) {
                uids.push(uid);
            }
        }
        Ok(uids)
    }

    /// How many messages one folder holds, including messages that left it.
    /// A folder stat needs the number, not every row.
    pub fn folder_message_count(&self, folder: &str) -> Result<usize, MailbakError> {
        let count: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM messages m JOIN folders f ON f.id = m.folder_id
              WHERE f.name = ?1",
            params![folder],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as usize)
    }

    /// Every message in one folder, newest first, including messages that
    /// left it. Syncing uses this to match held mail by Message-ID.
    pub fn folder_messages(&self, folder: &str) -> Result<Vec<MessageHeader>, MailbakError> {
        self.folder_messages_with(folder, None)
    }

    /// One folder's messages with a ceiling for the virtual tree. A folder
    /// above the limit is refused rather than silently indexed in part.
    pub fn folder_messages_capped(
        &self,
        folder: &str,
        limit: usize,
    ) -> Result<Vec<MessageHeader>, MailbakError> {
        self.folder_messages_with(folder, Some(limit))
    }

    fn folder_messages_with(
        &self,
        folder: &str,
        limit: Option<usize>,
    ) -> Result<Vec<MessageHeader>, MailbakError> {
        let limit = limit.map(|n| format!(" LIMIT {n}")).unwrap_or_default();
        let mut stmt = self.conn.prepare(&format!(
            "SELECT m.id, f.name, m.subject, m.from_name, m.from_addr, m.date,
                    m.size, m.has_attachments, m.left_folder_at
               FROM messages m JOIN folders f ON f.id = m.folder_id
              WHERE f.name = ?1
              ORDER BY m.date DESC, m.id DESC{limit}"
        ))?;
        let rows = stmt.query_map(params![folder], |row| {
            Ok(MessageHeader {
                id: row.get(0)?,
                folder: row.get(1)?,
                subject: row.get(2)?,
                from_name: row.get(3)?,
                from_addr: row.get(4)?,
                date: row.get(5)?,
                size: row.get(6)?,
                has_attachments: row.get::<_, i64>(7)? != 0,
                left_folder_at: row.get(8)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Every held message in a thread, newest first.
    /// The headers of every held message in a thread, newest first. The
    /// reading pane shows these while a folded message's body is still
    /// unread.
    pub fn thread_headers(&self, thread_key: &str) -> Result<Vec<MessageHeader>, MailbakError> {
        let limit = MAX_THREAD_MESSAGES + 1;
        let mut stmt = self.conn.prepare(&format!(
            "SELECT m.id, f.name, m.subject, m.from_name, m.from_addr, m.date,
                    m.size, m.has_attachments, m.left_folder_at
               FROM messages m JOIN folders f ON f.id = m.folder_id
              WHERE m.thread_key = ?1 AND m.left_folder_at IS NULL
              ORDER BY m.date DESC, m.id DESC
              LIMIT {limit}"
        ))?;
        let rows = stmt.query_map(params![thread_key], |row| {
            Ok(MessageHeader {
                id: row.get(0)?,
                folder: row.get(1)?,
                subject: row.get(2)?,
                from_name: row.get(3)?,
                from_addr: row.get(4)?,
                date: row.get(5)?,
                size: row.get(6)?,
                has_attachments: row.get::<_, i64>(7)? != 0,
                left_folder_at: row.get(8)?,
            })
        })?;
        let headers = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        if headers.len() > MAX_THREAD_MESSAGES {
            return Err(over_budget("conversation"));
        }
        Ok(headers)
    }

    pub fn thread_ids(&self, thread_key: &str) -> Result<Vec<i64>, MailbakError> {
        let limit = MAX_THREAD_MESSAGES + 1;
        let mut stmt = self.conn.prepare(&format!(
            "SELECT id FROM messages
              WHERE thread_key = ?1 AND left_folder_at IS NULL
              ORDER BY date DESC, id DESC
              LIMIT {limit}"
        ))?;
        let ids = stmt
            .query_map(params![thread_key], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<i64>>>()?;
        if ids.len() > MAX_THREAD_MESSAGES {
            return Err(over_budget("conversation"));
        }
        Ok(ids)
    }

    pub fn attachments_of(&self, message_id: i64) -> Result<Vec<StoredAttachment>, MailbakError> {
        let limit = MAX_MESSAGE_ATTACHMENTS + 1;
        let mut stmt = self.conn.prepare(&format!(
            "SELECT id, message_id, part_path, name, mime, size, blake3, inline
               FROM attachments WHERE message_id = ?1 ORDER BY id
               LIMIT {limit}"
        ))?;
        let rows = stmt.query_map(params![message_id], stored_attachment)?;
        let attachments = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        if attachments.len() > MAX_MESSAGE_ATTACHMENTS {
            return Err(over_budget("attachment"));
        }
        Ok(attachments)
    }

    /// One attachment index row, for a download or a save-to-Files action.
    pub fn attachment(&self, id: i64) -> Result<Option<StoredAttachment>, MailbakError> {
        Ok(self
            .conn
            .query_row(
                "SELECT id, message_id, part_path, name, mime, size, blake3, inline
                   FROM attachments WHERE id = ?1",
                params![id],
                stored_attachment,
            )
            .optional()?)
    }

    // ── People ─────────────────────────────────────────────────────────────

    /// Every address's mail, combined where the person merged addresses. The
    /// views sort by count, most recent mail or name; `q` matches a name or an
    /// address.
    pub fn people(&self, q: &str, sort: &str) -> Result<Vec<PersonSummary>, MailbakError> {
        let mut rows = self.person_summaries()?;
        let needle = q.trim().to_lowercase();
        if !needle.is_empty() {
            rows.retain(|person| {
                person.name.to_lowercase().contains(&needle)
                    || person
                        .addrs
                        .iter()
                        .any(|addr| addr.to_lowercase().contains(&needle))
            });
        }
        match sort {
            "recent" => {
                rows.sort_by(|a, b| b.last.cmp(&a.last).then_with(|| b.count.cmp(&a.count)))
            }
            "name" => rows.sort_by_key(|person| person.name.to_lowercase()),
            _ => rows.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| b.last.cmp(&a.last))),
        }
        Ok(rows)
    }

    fn person_summaries(&self) -> Result<Vec<PersonSummary>, MailbakError> {
        let owner = self.address()?;
        let sql = format!(
            "{APPEARANCES},
             pairs AS (
                 SELECT message_id, lower(addr) AS k, MAX(addr) AS addr,
                        MAX(CASE WHEN name <> '' THEN name END) AS name, date
                   FROM appearances
                  WHERE addr IS NOT NULL AND addr <> ''
                    AND lower(addr) <> lower(?1)
                  GROUP BY message_id, lower(addr), date
             ),
             ranked AS (
                 SELECT k, addr, name, date,
                        COUNT(*) OVER (PARTITION BY k) AS messages,
                        MIN(date) OVER (PARTITION BY k) AS first,
                        MAX(date) OVER (PARTITION BY k) AS last,
                        ROW_NUMBER() OVER (
                            PARTITION BY k
                            ORDER BY (name = '') ASC, date DESC
                        ) AS rn
                   FROM pairs
             )
             SELECT k,
                    COALESCE(MAX(CASE WHEN rn = 1 THEN addr END), k) AS addr,
                    COALESCE(MAX(CASE WHEN rn = 1 THEN name END), '') AS name,
                    MAX(messages) AS messages,
                    MIN(first) AS first,
                    MAX(last) AS last
               FROM ranked
              GROUP BY k"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map(params![owner], |row| {
            Ok(AddressRow {
                key_lower: row.get(0)?,
                addr: row.get(1)?,
                name: row.get(2)?,
                count: row.get(3)?,
                first: row.get(4)?,
                last: row.get(5)?,
            })
        })?;
        let addresses = rows.collect::<rusqlite::Result<Vec<_>>>()?;

        let sql = format!(
            "{APPEARANCES}
             SELECT lower(addr), COUNT(DISTINCT a.id)
               FROM appearances JOIN attachments a
                 ON a.message_id = appearances.message_id
              WHERE addr IS NOT NULL AND addr <> ''
                AND lower(addr) <> lower(?1)
              GROUP BY lower(addr)"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let attachment_rows = stmt
            .query_map(params![owner], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let attachments: HashMap<String, i64> = attachment_rows.into_iter().collect();

        let merges = self.merge_map()?;
        let mut groups: HashMap<String, PersonSummary> = HashMap::new();
        for row in addresses {
            let canonical = resolve_key(&merges, &row.key_lower);
            let entry = groups
                .entry(canonical.clone())
                .or_insert_with(|| PersonSummary {
                    key: row.addr.clone(),
                    name: row.name.clone(),
                    addrs: Vec::new(),
                    count: 0,
                    attachments: 0,
                    first: row.first,
                    last: row.last,
                });
            if row.key_lower == canonical {
                entry.key = row.addr.clone();
                if !row.name.is_empty() {
                    entry.name = row.name.clone();
                }
            } else if entry.name.is_empty() && !row.name.is_empty() {
                entry.name = row.name.clone();
            }
            if !entry
                .addrs
                .iter()
                .any(|addr| addr.eq_ignore_ascii_case(&row.addr))
            {
                entry.addrs.push(row.addr.clone());
            }
            entry.count += row.count;
            entry.attachments += attachments.get(&row.key_lower).copied().unwrap_or(0);
            entry.first = entry.first.min(row.first);
            entry.last = entry.last.max(row.last);
        }

        let mut rows: Vec<PersonSummary> = groups.into_values().collect();
        for person in &mut rows {
            if person.name.is_empty() {
                person.name = person.key.clone();
            }
            let key = person.key.clone();
            person
                .addrs
                .sort_by_key(|addr| !addr.eq_ignore_ascii_case(&key));
        }
        Ok(rows)
    }

    /// One person with their year counts and the people they often correspond
    /// with. Accepts any address in a merged group.
    pub fn person(&self, key: &str) -> Result<Option<PersonDetail>, MailbakError> {
        let key = key.trim();
        if key.is_empty() {
            return Ok(None);
        }
        let summaries = self.person_summaries()?;
        let Some(summary) = summaries.into_iter().find(|person| {
            person.key.eq_ignore_ascii_case(key)
                || person
                    .addrs
                    .iter()
                    .any(|addr| addr.eq_ignore_ascii_case(key))
        }) else {
            return Ok(None);
        };
        let owner = self.address()?;
        let addrs: Vec<String> = summary
            .addrs
            .iter()
            .map(|addr| addr.to_ascii_lowercase())
            .collect();
        let placeholders = vec!["?"; addrs.len()].join(",");

        let sql = format!(
            "{APPEARANCES}
             SELECT CAST(strftime('%Y', date, 'unixepoch') AS INTEGER) AS year,
                    COUNT(DISTINCT message_id)
               FROM appearances
              WHERE lower(addr) IN ({placeholders})
              GROUP BY year
              ORDER BY year"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let per_year = stmt
            .query_map(params_from_iter(addrs.iter()), |row| {
                Ok(PersonYear {
                    year: row.get(0)?,
                    count: row.get(1)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let sql = format!(
            "{APPEARANCES}
             SELECT y.message_id, y.addr, y.name, y.date
               FROM appearances a
               JOIN appearances y ON y.message_id = a.message_id
              WHERE lower(a.addr) IN ({placeholders})
                AND lower(y.addr) <> lower(a.addr)
                AND y.addr IS NOT NULL AND y.addr <> ''"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(addrs.iter()), |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })?;
        let owner = owner.to_ascii_lowercase();
        let own: HashSet<&str> = addrs.iter().map(String::as_str).collect();
        let mut others: HashMap<String, OtherRow> = HashMap::new();
        for row in rows {
            let (message_id, addr, name, date) = row?;
            let candidate = addr.to_ascii_lowercase();
            if candidate == owner || own.contains(candidate.as_str()) {
                continue;
            }
            let entry = others.entry(candidate).or_insert_with(|| OtherRow {
                addr: addr.clone(),
                name: String::new(),
                date,
                messages: HashSet::new(),
            });
            if !name.is_empty() && date >= entry.date {
                entry.name = name;
                entry.date = date;
            }
            entry.messages.insert(message_id);
        }
        let mut often_with: Vec<(usize, PersonLink)> = others
            .into_values()
            .map(|other| {
                let name = if other.name.is_empty() {
                    other.addr.clone()
                } else {
                    other.name
                };
                (
                    other.messages.len(),
                    PersonLink {
                        key: other.addr,
                        name,
                    },
                )
            })
            .collect();
        often_with.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.name.cmp(&b.1.name)));
        let often_with = often_with
            .into_iter()
            .take(5)
            .map(|(_, link)| link)
            .collect();

        Ok(Some(PersonDetail {
            key: summary.key,
            name: summary.name,
            addrs: summary.addrs,
            count: summary.count,
            attachments: summary.attachments,
            first: summary.first,
            last: summary.last,
            per_year,
            often_with,
        }))
    }

    /// Merge addresses into the first key's person. The map lives in
    /// `meta.people_merges`; it changes the views only and never touches mail.
    pub fn merge_people(&mut self, keys: &[String]) -> Result<(), MailbakError> {
        if keys.len() < 2 {
            return Ok(());
        }
        let mut merges = self.merge_map()?;
        let canonical = resolve_key(&merges, &keys[0].to_ascii_lowercase());
        merges.insert(canonical.clone(), canonical.clone());
        for key in &keys[1..] {
            let key = key.to_ascii_lowercase();
            merges.insert(key.clone(), canonical.clone());
            for value in merges.values_mut() {
                if value.as_str() == key.as_str() {
                    *value = canonical.clone();
                }
            }
        }
        let json = serde_json::to_string(&merges).map_err(internal)?;
        self.set_setting("people_merges", &json)
    }

    fn merge_map(&self) -> Result<HashMap<String, String>, MailbakError> {
        Ok(self
            .meta("people_merges")?
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default())
    }

    // ── Attachments, lists and events ──────────────────────────────────────

    /// A page of real attachments (inline images are excluded), filtered and
    /// sorted for the attachments view.
    pub fn attachments(&self, query: &AttachmentQuery) -> Result<AttachmentPage, MailbakError> {
        let mut where_sql = String::from("a.inline = 0");
        let mut values: Vec<Value> = Vec::new();

        match query.kind.as_str() {
            "pdf" => where_sql.push_str(" AND a.mime = 'application/pdf'"),
            "image" => where_sql.push_str(" AND a.mime LIKE 'image/%'"),
            "document" => where_sql.push_str(
                " AND (a.mime LIKE '%wordprocessing%'
                    OR a.mime LIKE '%spreadsheet%'
                    OR a.mime LIKE '%presentation%'
                    OR a.mime LIKE 'text/%')",
            ),
            "other" => where_sql.push_str(
                " AND a.mime <> 'application/pdf'
                  AND a.mime NOT LIKE 'image/%'
                  AND a.mime NOT LIKE '%wordprocessing%'
                  AND a.mime NOT LIKE '%spreadsheet%'
                  AND a.mime NOT LIKE '%presentation%'
                  AND a.mime NOT LIKE 'text/%'",
            ),
            _ => {}
        }
        if !query.from.trim().is_empty() {
            where_sql.push_str(
                " AND (m.from_name LIKE ? ESCAPE '\\' OR m.from_addr LIKE ? ESCAPE '\\')",
            );
            let term = like_contains(query.from.trim());
            values.push(Value::Text(term.clone()));
            values.push(Value::Text(term));
        }
        if let Some((start, end)) = year_bounds_of(query.year) {
            where_sql.push_str(" AND m.date >= ? AND m.date < ?");
            values.push(Value::Integer(start));
            values.push(Value::Integer(end));
        }

        let total = self.count_with(
            &format!(
                "SELECT COUNT(*)
                   FROM attachments a JOIN messages m ON m.id = a.message_id
                  WHERE {where_sql}"
            ),
            &values,
        )?;
        let order = match query.sort.as_str() {
            "oldest" => "m.date ASC, a.id ASC",
            "size" => "a.size DESC, a.id DESC",
            _ => "m.date DESC, a.id DESC",
        };
        let mut page_values = values;
        page_values.push(Value::Integer(page_limit(query.limit, DEFAULT_ATTACHMENTS)));
        page_values.push(Value::Integer(query.offset.max(0)));
        let sql = format!(
            "SELECT a.id, a.name, a.mime, a.size, a.message_id, m.from_name, m.date
               FROM attachments a JOIN messages m ON m.id = a.message_id
              WHERE {where_sql}
              ORDER BY {order}
              LIMIT ? OFFSET ?"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let items = stmt
            .query_map(params_from_iter(page_values.iter()), |row| {
                let mime: String = row.get(2)?;
                Ok(AttachmentItem {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    has_thumb: mime.starts_with("image/"),
                    mime,
                    size: row.get(3)?,
                    message_id: row.get(4)?,
                    from_name: row.get(5)?,
                    date: row.get(6)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(AttachmentPage { total, items })
    }

    /// Mailing lists and senders that carry `List-Id` or `List-Unsubscribe`
    /// headers. A list id groups a newsletter sent from several addresses;
    /// everything else groups by sender.
    pub fn subscriptions(&self, sort: &str) -> Result<Vec<Subscription>, MailbakError> {
        let order = match sort {
            "count" => "messages_count DESC, last DESC",
            "recent" => "last DESC",
            _ => "bytes DESC, last DESC",
        };
        let sql = format!(
            "WITH keyed AS (
                 SELECT CASE WHEN m.list_id <> '' THEN m.list_id
                             ELSE lower(m.from_addr) END AS k,
                        m.id, m.from_addr, m.from_name, m.list_unsubscribe,
                        m.date, m.size
                   FROM messages m
                  WHERE m.from_addr <> ''
                    AND (m.list_id <> '' OR m.list_unsubscribe <> '')
             ),
             scored AS (
                 SELECT keyed.*,
                        EXISTS (SELECT 1 FROM pending_deletes p
                                 WHERE p.message_id = keyed.id) AS staged,
                        ROW_NUMBER() OVER (PARTITION BY k ORDER BY date DESC) AS rn
                   FROM keyed
             )
             SELECT k, COUNT(*) AS messages_count, SUM(size) AS bytes,
                    MAX(date) AS last,
                    MAX(CASE WHEN rn = 1 THEN from_addr END) AS addr,
                    COALESCE(MAX(CASE WHEN rn = 1 THEN from_name END), '') AS name,
                    GROUP_CONCAT(list_unsubscribe, ',') AS unsubscribe,
                    CASE WHEN COUNT(*) = SUM(staged) THEN 1 ELSE 0 END AS pending
               FROM scored
              GROUP BY k
              ORDER BY {order}"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map([], |row| {
            let addr: String = row.get(4)?;
            let name: String = row.get(5)?;
            let unsubscribe: Option<String> = row.get(6)?;
            Ok(Subscription {
                key: row.get(0)?,
                name: if name.is_empty() { addr.clone() } else { name },
                addr,
                count: row.get(1)?,
                bytes: row.get(2)?,
                last: row.get(3)?,
                unsubscribe_url: unsubscribe.as_deref().and_then(unsubscribe_http),
                pending_delete: row.get::<_, i64>(7)? != 0,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Calendar events whose start falls in `[from, to)`. `to <= 0` means no
    /// upper bound.
    pub fn events(&self, from: i64, to: i64) -> Result<Vec<EventRow>, MailbakError> {
        let mut stmt = self.conn.prepare(
            "SELECT e.id, e.title, e.starts, e.ends, e.all_day, e.location,
                    e.message_id, m.subject
               FROM events e JOIN messages m ON m.id = e.message_id
              WHERE e.starts >= ?1 AND (?2 <= 0 OR e.starts < ?2)
              ORDER BY e.starts ASC, e.id ASC",
        )?;
        let rows = stmt.query_map(params![from, to], |row| {
            Ok(EventRow {
                id: row.get(0)?,
                title: row.get(1)?,
                starts: row.get(2)?,
                ends: row.get(3)?,
                all_day: row.get::<_, i64>(4)? != 0,
                location: row.get(5)?,
                message_id: row.get(6)?,
                source: row.get(7)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// The storage view: where the bytes went, grouped the way the caller asks.
    pub fn storage(&self, by: &str) -> Result<StoragePage, MailbakError> {
        let (sql, label_is_key) = match by {
            "year" => (
                "SELECT CAST(strftime('%Y', m.date, 'unixepoch') AS TEXT) AS k, '',
                        COUNT(*), COALESCE(SUM(m.size), 0),
                        CASE WHEN COUNT(*) = SUM(EXISTS (
                                 SELECT 1 FROM pending_deletes p
                                  WHERE p.message_id = m.id))
                             THEN 1 ELSE 0 END
                   FROM messages m
                  GROUP BY CAST(strftime('%Y', m.date, 'unixepoch') AS TEXT)
                  ORDER BY COALESCE(SUM(m.size), 0) DESC
                  LIMIT 50",
                true,
            ),
            "folder" => (
                "SELECT f.name, '', COUNT(*), COALESCE(SUM(m.size), 0),
                        CASE WHEN COUNT(*) = SUM(EXISTS (
                                 SELECT 1 FROM pending_deletes p
                                  WHERE p.message_id = m.id))
                             THEN 1 ELSE 0 END
                   FROM messages m JOIN folders f ON f.id = m.folder_id
                  GROUP BY f.id
                  ORDER BY COALESCE(SUM(m.size), 0) DESC
                  LIMIT 50",
                true,
            ),
            "largest" => (
                "SELECT CAST(m.id AS TEXT), m.subject, 1, m.size,
                        EXISTS (SELECT 1 FROM pending_deletes p
                                 WHERE p.message_id = m.id)
                   FROM messages m
                  ORDER BY m.size DESC, m.id ASC
                  LIMIT 50",
                false,
            ),
            _ => (
                "SELECT lower(m.from_addr),
                        COALESCE((SELECT x.from_name FROM messages x
                                   WHERE lower(x.from_addr) = lower(m.from_addr)
                                     AND x.from_name <> ''
                                   ORDER BY x.date DESC LIMIT 1), m.from_addr),
                        COUNT(*), COALESCE(SUM(m.size), 0),
                        CASE WHEN COUNT(*) = SUM(EXISTS (
                                 SELECT 1 FROM pending_deletes p
                                  WHERE p.message_id = m.id))
                             THEN 1 ELSE 0 END
                   FROM messages m
                  WHERE m.from_addr <> ''
                  GROUP BY lower(m.from_addr)
                  ORDER BY COALESCE(SUM(m.size), 0) DESC
                  LIMIT 50",
                false,
            ),
        };
        let mut stmt = self.conn.prepare(sql)?;
        let rows = stmt.query_map([], |row| {
            let key: String = row.get(0)?;
            let label: String = row.get(1)?;
            Ok(StorageRow {
                label: if label_is_key && label.is_empty() {
                    key.clone()
                } else {
                    label
                },
                key,
                count: row.get(2)?,
                bytes: row.get(3)?,
                pending_delete: row.get::<_, i64>(4)? != 0,
            })
        })?;
        Ok(StoragePage {
            file_bytes: self.file_bytes(),
            reclaimable_bytes: self.reclaimable_bytes()?,
            messages: self.count("SELECT COUNT(*) FROM messages")?,
            attachments: self.count("SELECT COUNT(*) FROM attachments")?,
            rows: rows.collect::<rusqlite::Result<Vec<_>>>()?,
        })
    }

    /// Messages that left their folder, newest departure first.
    pub fn left(&self, query: &LeftQuery) -> Result<LeftPage, MailbakError> {
        let mut where_sql = String::from("m.left_folder_at IS NOT NULL");
        let mut values: Vec<Value> = Vec::new();
        if !query.folder.trim().is_empty() {
            where_sql.push_str(" AND f.name = ?");
            values.push(Value::Text(query.folder.trim().to_string()));
        }
        if let Some((start, end)) = year_bounds_of(query.year) {
            where_sql.push_str(" AND m.left_folder_at >= ? AND m.left_folder_at < ?");
            values.push(Value::Integer(start));
            values.push(Value::Integer(end));
        }
        let total = self.count_with(
            &format!(
                "SELECT COUNT(*)
                   FROM messages m JOIN folders f ON f.id = m.folder_id
                  WHERE {where_sql}"
            ),
            &values,
        )?;
        let mut page_values = values;
        page_values.push(Value::Integer(page_limit(query.limit, DEFAULT_LEFT)));
        page_values.push(Value::Integer(query.offset.max(0)));
        let sql = format!(
            "SELECT m.id, m.from_name, m.from_addr, m.subject, f.name,
                    m.left_folder_at,
                    EXISTS (SELECT 1 FROM pending_deletes p
                             WHERE p.message_id = m.id)
               FROM messages m JOIN folders f ON f.id = m.folder_id
              WHERE {where_sql}
              ORDER BY m.left_folder_at DESC, m.id DESC
              LIMIT ? OFFSET ?"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let items = stmt
            .query_map(params_from_iter(page_values.iter()), |row| {
                Ok(LeftItem {
                    id: row.get(0)?,
                    from_name: row.get(1)?,
                    from_addr: row.get(2)?,
                    subject: row.get(3)?,
                    folder: row.get(4)?,
                    left_at: row.get(5)?,
                    pending_delete: row.get::<_, i64>(6)? != 0,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(LeftPage { total, items })
    }

    // ── Staged deletes ─────────────────────────────────────────────────────

    /// What the frame's Save would remove right now.
    pub fn pending_deletes(&self) -> Result<PendingDeletes, MailbakError> {
        let mut stmt = self.conn.prepare(
            "SELECT m.id, m.size
               FROM pending_deletes p JOIN messages m ON m.id = p.message_id
              ORDER BY m.id",
        )?;
        let rows = stmt.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))?;
        let mut message_ids = Vec::new();
        let mut bytes = 0;
        for row in rows {
            let (id, size) = row?;
            message_ids.push(id);
            bytes += size;
        }
        Ok(PendingDeletes {
            count: message_ids.len() as i64,
            message_ids,
            bytes,
        })
    }

    /// Stage a group of messages. Staging by sender or by moved-or-deleted
    /// expands to the message ids at this moment, so the pending table always
    /// holds exactly the rows Save will remove.
    pub fn stage_deletes(
        &mut self,
        selector: &DeleteSelector,
    ) -> Result<StageResult, MailbakError> {
        let at = now_unix();
        let added = match selector {
            DeleteSelector::MessageIds(ids) => {
                let ids = serde_json::to_string(ids).map_err(internal)?;
                self.conn.execute(
                    "INSERT OR IGNORE INTO pending_deletes (message_id, staged_at)
                     SELECT m.id, ?2 FROM messages m
                      WHERE m.id IN (SELECT value FROM json_each(?1))",
                    params![ids, at],
                )?
            }
            DeleteSelector::Sender(sender) => self.conn.execute(
                // A subscription row is keyed by its List-ID, which can span
                // several sender addresses; a plain sender still matches by
                // address. Callers send the row's key.
                "INSERT OR IGNORE INTO pending_deletes (message_id, staged_at)
                 SELECT m.id, ?2 FROM messages m
                  WHERE lower(m.from_addr) = lower(?1) OR m.list_id = ?1",
                params![sender, at],
            )?,
            DeleteSelector::Left { folder, year } => {
                let mut sql = String::from(
                    "INSERT OR IGNORE INTO pending_deletes (message_id, staged_at)
                     SELECT m.id, ? FROM messages m
                       JOIN folders f ON f.id = m.folder_id
                      WHERE m.left_folder_at IS NOT NULL",
                );
                let mut values = vec![Value::Integer(at)];
                if !folder.trim().is_empty() {
                    sql.push_str(" AND f.name = ?");
                    values.push(Value::Text(folder.trim().to_string()));
                }
                if let Some((start, end)) = year_bounds_of(*year) {
                    sql.push_str(" AND m.left_folder_at >= ? AND m.left_folder_at < ?");
                    values.push(Value::Integer(start));
                    values.push(Value::Integer(end));
                }
                self.conn.execute(&sql, params_from_iter(values.iter()))?
            }
        };
        let pending = self.pending_deletes()?;
        Ok(StageResult {
            added: added as i64,
            count: pending.count,
            bytes: pending.bytes,
        })
    }

    /// Remove a group from the staged set.
    pub fn unstage_deletes(
        &mut self,
        selector: &DeleteSelector,
    ) -> Result<RemoveResult, MailbakError> {
        match selector {
            DeleteSelector::MessageIds(ids) => {
                let ids = serde_json::to_string(ids).map_err(internal)?;
                self.conn.execute(
                    "DELETE FROM pending_deletes
                      WHERE message_id IN (SELECT value FROM json_each(?1))",
                    params![ids],
                )?;
            }
            DeleteSelector::Sender(sender) => {
                self.conn.execute(
                    "DELETE FROM pending_deletes
                      WHERE message_id IN (
                          SELECT id FROM messages
                           WHERE lower(from_addr) = lower(?1) OR list_id = ?1)",
                    params![sender],
                )?;
            }
            DeleteSelector::Left { folder, year } => {
                let mut sql = String::from(
                    "DELETE FROM pending_deletes
                      WHERE message_id IN (
                          SELECT m.id FROM messages m
                            JOIN folders f ON f.id = m.folder_id
                           WHERE m.left_folder_at IS NOT NULL",
                );
                let mut values: Vec<Value> = Vec::new();
                if !folder.trim().is_empty() {
                    sql.push_str(" AND f.name = ?");
                    values.push(Value::Text(folder.trim().to_string()));
                }
                if let Some((start, end)) = year_bounds_of(*year) {
                    sql.push_str(" AND m.left_folder_at >= ? AND m.left_folder_at < ?");
                    values.push(Value::Integer(start));
                    values.push(Value::Integer(end));
                }
                sql.push(')');
                self.conn.execute(&sql, params_from_iter(values.iter()))?;
            }
        }
        let pending = self.pending_deletes()?;
        Ok(RemoveResult {
            count: pending.count,
            bytes: pending.bytes,
        })
    }

    /// Delete message rows in batches (attachments and events cascade) and
    /// clear their pending entries. Tombstones are the caller's next step.
    pub fn delete_messages(&mut self, ids: &[i64]) -> Result<usize, MailbakError> {
        let mut removed = 0;
        for batch in ids.chunks(INSERT_BATCH) {
            let batch = serde_json::to_string(batch).map_err(internal)?;
            let tx = self.conn.transaction()?;
            tx.execute(
                "DELETE FROM pending_deletes
                  WHERE message_id IN (SELECT value FROM json_each(?1))",
                params![batch],
            )?;
            removed += tx.execute(
                "DELETE FROM messages
                  WHERE id IN (SELECT value FROM json_each(?1))",
                params![batch],
            )?;
            tx.commit()?;
        }
        Ok(removed)
    }

    /// Write the tombstone that stops a deleted message from syncing again.
    ///
    /// The folder's current `UIDVALIDITY` is recorded with the UID: after the
    /// server renumbers a folder, that number may belong to different mail.
    pub fn tombstone(
        &mut self,
        folder_id: i64,
        uid: u32,
        message_id: &str,
    ) -> Result<(), MailbakError> {
        self.conn.execute(
            "INSERT OR REPLACE INTO tombstones (folder_id, uid, uidvalidity, message_id)
             SELECT ?1, ?2, COALESCE((SELECT uidvalidity FROM folders WHERE id = ?1), 0), ?3",
            params![folder_id, uid, message_id],
        )?;
        Ok(())
    }

    /// A message's folder, UID and Message-ID, for the tombstone writer.
    pub fn message_identity(&self, id: i64) -> Result<Option<(i64, u32, String)>, MailbakError> {
        Ok(self
            .conn
            .query_row(
                "SELECT folder_id, uid, message_id FROM messages WHERE id = ?1",
                params![id],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)? as u32,
                        row.get(2)?,
                    ))
                },
            )
            .optional()?)
    }

    /// Look up a held message by its `Message-ID` inside one folder. After a
    /// `UIDVALIDITY` change sync uses this to re-match the message it already
    /// holds instead of downloading a second copy.
    pub fn message_by_message_id(
        &self,
        folder_id: i64,
        message_id: &str,
    ) -> Result<Option<i64>, MailbakError> {
        if message_id.is_empty() {
            return Ok(None);
        }
        Ok(self
            .conn
            .query_row(
                "SELECT id FROM messages
                  WHERE folder_id = ?1 AND message_id = ?2
                  ORDER BY id LIMIT 1",
                params![folder_id, message_id],
                |row| row.get(0),
            )
            .optional()?)
    }

    /// Point a re-matched message at its new UID after a `UIDVALIDITY` change.
    pub fn set_message_uid(&mut self, id: i64, uid: u32) -> Result<bool, MailbakError> {
        let changed = self.conn.execute(
            "UPDATE messages SET uid = ?2 WHERE id = ?1",
            params![id, uid],
        )?;
        Ok(changed > 0)
    }

    /// Drop every staged delete without touching the messages.
    pub fn clear_pending_deletes(&mut self) -> Result<(), MailbakError> {
        self.conn.execute("DELETE FROM pending_deletes", [])?;
        Ok(())
    }

    // ── Maintenance ────────────────────────────────────────────────────────

    /// Bytes the file occupies. A file opened from disk answers from its
    /// metadata; an in-memory store falls back to SQLite's page count.
    pub fn file_bytes(&self) -> u64 {
        if let Some(path) = &self.path
            && let Ok(meta) = std::fs::metadata(path)
        {
            return meta.len();
        }
        self.page_bytes().unwrap_or(0)
    }

    fn page_bytes(&self) -> Result<u64, MailbakError> {
        let pages: i64 = self
            .conn
            .pragma_query_value(None, "page_count", |row| row.get(0))?;
        let size: i64 = self
            .conn
            .pragma_query_value(None, "page_size", |row| row.get(0))?;
        Ok((pages.max(0) * size.max(0)) as u64)
    }

    /// Bytes SQLite has already freed and an incremental vacuum can return.
    pub fn reclaimable_bytes(&self) -> Result<u64, MailbakError> {
        let free: i64 = self
            .conn
            .pragma_query_value(None, "freelist_count", |row| row.get(0))?;
        let size: i64 = self
            .conn
            .pragma_query_value(None, "page_size", |row| row.get(0))?;
        Ok((free.max(0) * size.max(0)) as u64)
    }

    /// Return freed pages to the filesystem. Callers decide when it is worth
    /// the rewrite; the commit path checks the free share first.
    pub fn incremental_vacuum(&mut self) -> Result<(), MailbakError> {
        self.conn.execute_batch("PRAGMA incremental_vacuum;")?;
        self.vacuumed = true;
        Ok(())
    }

    fn folder_id(&self, name: &str) -> Result<Option<i64>, MailbakError> {
        Ok(self
            .conn
            .query_row(
                "SELECT id FROM folders WHERE name = ?1",
                params![name],
                |row| row.get(0),
            )
            .optional()?)
    }

    fn people_count(&self) -> Result<i64, MailbakError> {
        let owner = self.address()?;
        let sql = format!(
            "{APPEARANCES}
             SELECT DISTINCT lower(addr)
               FROM appearances
              WHERE addr IS NOT NULL AND addr <> ''
                AND lower(addr) <> lower(?1)"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let addresses = stmt
            .query_map(params![owner], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        let merges = self.merge_map()?;
        let mut people = HashSet::new();
        for addr in addresses {
            people.insert(resolve_key(&merges, &addr));
        }
        Ok(people.len() as i64)
    }
}

/// The columns every conversation row reads, in [`ConversationRow`] order.
const CONVERSATION_COLUMNS: &str = "m.id, m.thread_key, m.subject, m.snippet,
        m.date, m.from_name, m.from_addr, m.to_json, m.cc_json, m.flags,
        m.has_attachments, f.name,
        EXISTS (SELECT 1 FROM pending_deletes p WHERE p.message_id = m.id)";

/// One row of a conversation query, before grouping.
struct ConversationRow {
    id: i64,
    thread: String,
    subject: String,
    snippet: String,
    date: i64,
    from: Person,
    to: Vec<Person>,
    cc: Vec<Person>,
    flags: u8,
    has_attachments: bool,
    folder: String,
    pending_delete: bool,
}

struct AddressRow {
    key_lower: String,
    addr: String,
    name: String,
    count: i64,
    first: i64,
    last: i64,
}

struct OtherRow {
    addr: String,
    name: String,
    date: i64,
    messages: HashSet<i64>,
}

/// Collapse one thread's rows (newest first) into the list item.
fn conversation_item(rows: Vec<ConversationRow>, owner: &str) -> ConversationItem {
    let newest = &rows[0];
    ConversationItem {
        id: newest.id,
        thread: newest.thread.clone(),
        subject: newest.subject.clone(),
        snippet: newest.snippet.clone(),
        people: participants(&rows, owner),
        count: rows.len() as i64,
        date: newest.date,
        unread: rows.iter().any(|row| row.flags & FLAG_SEEN == 0),
        has_attachments: rows.iter().any(|row| row.has_attachments),
        folder: newest.folder.clone(),
        pending_delete: rows.iter().any(|row| row.pending_delete),
    }
}

/// Everyone in the thread except the account owner, newest first.
fn participants(rows: &[ConversationRow], owner: &str) -> Vec<Person> {
    let owner = owner.to_ascii_lowercase();
    let mut seen = HashSet::new();
    let mut people = Vec::new();
    for row in rows {
        for person in std::iter::once(&row.from)
            .chain(row.to.iter())
            .chain(row.cc.iter())
        {
            if person.addr.is_empty() {
                continue;
            }
            let key = person.addr.to_ascii_lowercase();
            if !owner.is_empty() && key == owner {
                continue;
            }
            if seen.insert(key) {
                people.push(person.clone());
            }
        }
    }
    people
}

fn record_skipped_rows(
    conn: &Connection,
    folder_id: i64,
    items: &[(u32, u64)],
    at: i64,
) -> Result<(), MailbakError> {
    for (uid, size) in items {
        conn.execute(
            "INSERT INTO skipped_large (folder_id, uid, size, noticed_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(folder_id, uid) DO UPDATE SET size = excluded.size",
            params![folder_id, i64::from(*uid), *size as i64, at],
        )?;
    }
    Ok(())
}

fn insert_one(conn: &Connection, message: &NewMessage) -> Result<Option<i64>, MailbakError> {
    if is_tombstoned_conn(conn, message.folder_id, message.uid, &message.message_id)? {
        return Ok(None);
    }
    let existing: Option<i64> = conn
        .query_row(
            "SELECT id FROM messages WHERE folder_id = ?1 AND uid = ?2",
            params![message.folder_id, message.uid],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        return Ok(Some(id));
    }
    let to_json = serde_json::to_string(&message.to).unwrap_or_else(|_| "[]".to_string());
    let cc_json = serde_json::to_string(&message.cc).unwrap_or_else(|_| "[]".to_string());
    conn.execute(
        "INSERT INTO messages
             (folder_id, uid, message_id, thread_key, date, from_name, from_addr,
              to_json, cc_json, subject, snippet, flags, size, has_attachments,
              list_id, list_unsubscribe, raw_zstd)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
                 ?15, ?16, ?17)",
        params![
            message.folder_id,
            message.uid,
            message.message_id,
            message.thread_key,
            message.date,
            message.from_name,
            message.from_addr,
            to_json,
            cc_json,
            message.subject,
            message.snippet,
            message.flags,
            message.size,
            message.has_attachments,
            message.list_id,
            message.list_unsubscribe,
            message.raw_zstd,
        ],
    )?;
    let id = conn.last_insert_rowid();
    for attachment in &message.attachments {
        conn.execute(
            "INSERT INTO attachments
                 (message_id, part_path, name, mime, size, blake3, inline)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                id,
                attachment.part_path,
                attachment.name,
                attachment.mime,
                attachment.size,
                attachment.blake3,
                attachment.inline,
            ],
        )?;
    }
    for event in &message.events {
        conn.execute(
            "INSERT INTO events (message_id, title, starts, ends, all_day, location)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                id,
                event.title,
                event.starts,
                event.ends,
                event.all_day,
                event.location,
            ],
        )?;
    }
    Ok(Some(id))
}

fn is_tombstoned_conn(
    conn: &Connection,
    folder_id: i64,
    uid: u32,
    message_id: &str,
) -> Result<bool, MailbakError> {
    Ok(conn.query_row(
        "SELECT EXISTS (
             SELECT 1 FROM tombstones t
              JOIN folders f ON f.id = t.folder_id
              WHERE (t.folder_id = ?1 AND t.uid = ?2 AND t.uidvalidity = f.uidvalidity)
                 OR (?3 <> '' AND t.message_id = ?3))",
        params![folder_id, uid, message_id],
        |row| row.get(0),
    )?)
}

fn stored_attachment(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredAttachment> {
    Ok(StoredAttachment {
        id: row.get(0)?,
        message_id: row.get(1)?,
        part_path: row.get(2)?,
        name: row.get(3)?,
        mime: row.get(4)?,
        size: row.get(5)?,
        blake3: row.get(6)?,
        inline: row.get::<_, i64>(7)? != 0,
    })
}

fn put_meta(conn: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO meta (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

fn select_folders(conn: &Connection, names: &[String]) -> rusqlite::Result<()> {
    conn.execute("UPDATE folders SET selected = 0", [])?;
    for name in names {
        // A folder chosen in the wizard has not reached the file yet: the test
        // step stores nothing, and the first sync only learns the roles and
        // counts. Keep the name so the selection survives that gap.
        conn.execute(
            "INSERT OR IGNORE INTO folders (name, role) VALUES (?1, 'other')",
            params![name],
        )?;
        conn.execute(
            "UPDATE folders SET selected = 1 WHERE name = ?1",
            params![name],
        )?;
    }
    Ok(())
}

fn people_from_json(raw: String) -> Vec<Person> {
    serde_json::from_str(&raw).unwrap_or_default()
}

fn internal(error: impl std::fmt::Display) -> MailbakError {
    MailbakError::Internal(error.to_string())
}

fn page_limit(limit: i64, default: i64) -> i64 {
    if limit <= 0 {
        default
    } else {
        limit.min(MAX_PAGE)
    }
}

/// A `%term%` pattern with SQL wildcards in the term escaped for `ESCAPE '\'`.
fn like_contains(term: &str) -> String {
    let mut pattern = String::with_capacity(term.len() + 2);
    pattern.push('%');
    for ch in term.chars() {
        if matches!(ch, '%' | '_' | '\\') {
            pattern.push('\\');
        }
        pattern.push(ch);
    }
    pattern.push('%');
    pattern
}

fn year_bounds_of(year: i64) -> Option<(i64, i64)> {
    if !(1..=9998).contains(&year) {
        return None;
    }
    Some(year_bounds(year as i32))
}

/// The first and last second (exclusive end) of a UTC year.
fn year_bounds(year: i32) -> (i64, i64) {
    (
        days_from_civil(year, 1) * 86_400,
        days_from_civil(year + 1, 1) * 86_400,
    )
}

/// Days since 1970-01-01 for the first of January in `year`. Howard Hinnant's
/// civil-date algorithm, in its 400-year era form.
fn days_from_civil(year: i32, month: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = i64::from(year - era * 400);
    let month_prime = i64::from((month + 9) % 12);
    let day_of_year = (153 * month_prime + 2) / 5;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    i64::from(era) * 146_097 + day_of_era - 719_468
}

/// Follow a merge chain to its root. The cap makes a corrupt map harmless.
fn resolve_key(merges: &HashMap<String, String>, key: &str) -> String {
    let mut current = key.to_string();
    for _ in 0..8 {
        match merges.get(&current) {
            Some(next) if next.as_str() != current.as_str() => current = next.clone(),
            _ => break,
        }
    }
    current
}

/// The first `http(s)` URL in a `List-Unsubscribe` header. A `mailto:` is not
/// an unsubscribe link the browser can open, so it is skipped.
fn unsubscribe_http(raw: &str) -> Option<String> {
    for part in raw.split(',') {
        let candidate = part
            .trim()
            .trim_start_matches('<')
            .trim_end_matches('>')
            .trim();
        let lower = candidate.to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") {
            return Some(candidate.to_string());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWNER_ADDR: &str = "maria@chenfamily.example";
    const OWNER_NAME: &str = "Maria";

    fn test_store() -> Store {
        let conn = Connection::open_in_memory().unwrap();
        schema::create(&conn).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        Store::from_connection(conn)
    }

    fn seeded_store() -> Store {
        let mut store = test_store();
        store.set_setting("address", OWNER_ADDR).unwrap();
        store.set_setting("provider", "fastmail").unwrap();
        store
    }

    fn add_folder(store: &mut Store, name: &str, role: &str, count: i64) -> i64 {
        store.upsert_folder(name, role, count).unwrap()
    }

    fn owner() -> Person {
        Person {
            name: OWNER_NAME.to_string(),
            addr: OWNER_ADDR.to_string(),
        }
    }

    fn message(
        folder: i64,
        uid: u32,
        thread: &str,
        subject: &str,
        from_name: &str,
        from_addr: &str,
        date: i64,
    ) -> NewMessage {
        NewMessage {
            folder_id: folder,
            uid,
            message_id: format!("<{folder}.{uid}@example>"),
            thread_key: thread.to_string(),
            date,
            from_name: from_name.to_string(),
            from_addr: from_addr.to_string(),
            to: vec![owner()],
            cc: Vec::new(),
            subject: subject.to_string(),
            snippet: format!("{subject} snippet"),
            flags: FLAG_SEEN,
            size: 1_000,
            has_attachments: false,
            list_id: String::new(),
            list_unsubscribe: String::new(),
            raw_zstd: b"raw message".to_vec(),
            attachments: Vec::new(),
            events: Vec::new(),
        }
    }

    fn insert(store: &mut Store, message: &NewMessage) -> i64 {
        store
            .insert_message(message)
            .unwrap()
            .expect("message is not tombstoned")
    }

    fn day(year: i32, offset: i64) -> i64 {
        year_bounds(year).0 + offset * 86_400
    }

    #[test]
    fn settings_round_trip_and_state() {
        let mut store = seeded_store();
        add_folder(&mut store, "Inbox", "inbox", 10);
        add_folder(&mut store, "Sent", "sent", 4);
        let settings = Settings {
            folders: vec!["Inbox".to_string(), "Sent".to_string()],
            schedule: "6h".to_string(),
            paused: true,
            index_search: false,
            index_ocr: true,
            index_photos: false,
        };
        store.save_settings(&settings).unwrap();
        assert_eq!(store.settings().unwrap(), settings);
        assert_eq!(store.state().unwrap(), "paused");

        store
            .set_problem("needs_reconnect", "This backup needs to sign in again.")
            .unwrap();
        assert_eq!(store.state().unwrap(), "reconnect");
        let problem = store.problem().unwrap().unwrap();
        assert_eq!(problem.code, "needs_reconnect");
        assert!(problem.message.contains("sign in again"));

        store.clear_problem().unwrap();
        assert_eq!(
            store.state().unwrap(),
            "paused",
            "clearing a problem does not resume a paused backup"
        );
        assert!(store.problem().unwrap().is_none());

        store.set_setting("paused", "0").unwrap();
        assert!(!store.settings().unwrap().paused);
        assert_eq!(store.state().unwrap(), "ready");
    }

    #[test]
    fn folders_carry_counts_and_uidvalidity() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 12_408);
        let mut unread = message(
            inbox,
            1,
            "t1",
            "Hello",
            "Alice",
            "alice@example",
            day(2026, 100),
        );
        unread.flags = 0;
        insert(&mut store, &unread);
        insert(
            &mut store,
            &message(
                inbox,
                2,
                "t1",
                "Re: Hello",
                "Alice",
                "alice@example",
                day(2026, 101),
            ),
        );

        let folder = store.folder("Inbox").unwrap().unwrap();
        assert_eq!(folder.count, 12_408, "server count as last seen");
        assert_eq!(folder.held, 2);
        assert_eq!(folder.unread, 1);
        assert_eq!(store.folders().unwrap().len(), 1);

        assert!(store.set_folder_uidvalidity(inbox, 7).unwrap());
        assert_eq!(store.folder("Inbox").unwrap().unwrap().uidvalidity, 7);
        assert_eq!(store.folder("Inbox").unwrap().unwrap().last_uid, 0);

        store.set_last_uid(inbox, 42).unwrap();
        assert!(!store.set_folder_uidvalidity(inbox, 7).unwrap());
        assert_eq!(store.folder("Inbox").unwrap().unwrap().last_uid, 42);

        assert!(store.set_folder_uidvalidity(inbox, 8).unwrap());
        assert_eq!(store.folder("Inbox").unwrap().unwrap().last_uid, 0);
    }

    #[test]
    fn selection_survives_before_first_sync() {
        let mut store = seeded_store();
        store
            .save_settings(&Settings {
                folders: vec!["Inbox".to_string(), "Projects".to_string()],
                ..Settings::default()
            })
            .unwrap();
        assert_eq!(
            store.settings().unwrap().folders,
            vec!["Inbox".to_string(), "Projects".to_string()]
        );
        let folders = store.folders().unwrap();
        assert_eq!(folders.len(), 2);
        assert!(folders.iter().all(|folder| folder.selected));
        assert!(folders.iter().all(|folder| folder.role == "other"));
    }

    #[test]
    fn insert_is_idempotent_and_respects_tombstones() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 3);
        let first = message(
            inbox,
            10,
            "t1",
            "One",
            "Alice",
            "alice@example",
            day(2026, 1),
        );
        let id = insert(&mut store, &first);
        assert_eq!(insert(&mut store, &first), id, "same folder and uid");
        assert_eq!(
            store
                .message_by_message_id(inbox, &first.message_id)
                .unwrap(),
            Some(id)
        );
        assert!(store.set_message_uid(id, 20).unwrap());
        assert_eq!(store.message_identity(id).unwrap().unwrap().1, 20);
        assert!(store.update_flags(inbox, 20, FLAG_SEEN).unwrap());
        assert!(!store.update_flags(inbox, 10, FLAG_SEEN).unwrap());

        store.tombstone(inbox, 11, "<deleted@example>").unwrap();
        let mut deleted = message(inbox, 11, "t2", "Two", "Bob", "bob@example", day(2026, 2));
        deleted.message_id = "<deleted@example>".to_string();
        assert!(store.insert_message(&deleted).unwrap().is_none());
        assert_eq!(store.counts().unwrap().messages, 1);
    }

    #[test]
    fn a_renumbered_folder_can_reuse_a_tombstoned_uid() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 1);
        store.set_folder_uidvalidity(inbox, 4).unwrap();
        store.tombstone(inbox, 7, "<gone@example>").unwrap();

        // The server renumbered the folder: UID 7 is now different mail.
        store.set_folder_uidvalidity(inbox, 5).unwrap();
        let fresh = message(inbox, 7, "t9", "New", "Cara", "cara@example", day(2026, 3));
        assert!(
            store.insert_message(&fresh).unwrap().is_some(),
            "a new epoch's UID must not be read as the deleted message"
        );

        // The deleted message itself stays out whichever UID it now has.
        let mut again = message(inbox, 8, "t8", "Old", "Bob", "bob@example", day(2026, 4));
        again.message_id = "<gone@example>".to_string();
        assert!(
            store.insert_message(&again).unwrap().is_none(),
            "the Message-ID still names a deleted message"
        );
    }

    #[test]
    fn mark_left_sets_and_clears_the_mark() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 2);
        insert(
            &mut store,
            &message(
                inbox,
                1,
                "t1",
                "One",
                "Alice",
                "alice@example",
                day(2026, 1),
            ),
        );
        insert(
            &mut store,
            &message(inbox, 2, "t2", "Two", "Bob", "bob@example", day(2026, 2)),
        );

        let outcome = store.mark_left(inbox, &[1], day(2026, 30)).unwrap();
        assert_eq!(
            outcome,
            LeftOutcome {
                marked: 1,
                cleared: 0
            }
        );
        assert_eq!(store.left(&LeftQuery::default()).unwrap().total, 1);
        let headers = store.folder_messages("Inbox").unwrap();
        assert_eq!(headers.len(), 2, "the container lists left messages too");
        assert_eq!(
            headers
                .iter()
                .filter(|header| header.left_folder_at.is_some())
                .count(),
            1
        );

        let outcome = store.mark_left(inbox, &[1, 2], day(2026, 31)).unwrap();
        assert_eq!(
            outcome,
            LeftOutcome {
                marked: 0,
                cleared: 1
            }
        );
        assert_eq!(store.left(&LeftQuery::default()).unwrap().total, 0);
        assert_eq!(store.counts().unwrap().messages, 2, "nothing is deleted");
    }

    #[test]
    fn conversations_group_filter_and_page() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 4);
        let sent = add_folder(&mut store, "Sent", "sent", 1);
        let base = day(2026, 300);

        let mut first = message(
            inbox,
            1,
            "t1",
            "Kitchen quote",
            "Alice",
            "alice@example",
            base,
        );
        first.flags = 0;
        first.has_attachments = true;
        first.attachments.push(NewAttachment {
            part_path: "1.1".to_string(),
            name: "quote.pdf".to_string(),
            mime: "application/pdf".to_string(),
            size: 200,
            blake3: "abc".to_string(),
            inline: false,
        });
        insert(&mut store, &first);
        insert(
            &mut store,
            &message(
                inbox,
                2,
                "t1",
                "Re: Kitchen quote",
                "Alice",
                "alice@example",
                base - 600,
            ),
        );
        insert(
            &mut store,
            &message(
                inbox,
                3,
                "t2",
                "Saturday hike",
                "Bob",
                "bob@example",
                base - 2_000,
            ),
        );
        let mut sent_message = message(sent, 4, "t3", "Thanks", "Maria", OWNER_ADDR, base - 3_000);
        sent_message.to = vec![Person {
            name: "Alice".to_string(),
            addr: "alice@example".to_string(),
        }];
        insert(&mut store, &sent_message);
        insert(
            &mut store,
            &message(
                inbox,
                5,
                "t4",
                "Old notice",
                "Landlord",
                "landlord@example",
                base - 4_000,
            ),
        );
        store.mark_left(inbox, &[1, 2, 3], base + 100).unwrap();

        let page = store.conversations(&ConversationQuery::default()).unwrap();
        assert_eq!(page.total, 3, "the left message is not a conversation");
        assert_eq!(page.items.len(), 3);
        assert_eq!(page.items[0].thread, "t1");
        assert_eq!(page.items[0].count, 2);
        assert!(page.items[0].unread);
        assert!(page.items[0].has_attachments);
        assert_eq!(page.items[0].people.len(), 1);
        assert_eq!(page.items[0].people[0].addr, "alice@example");

        let inbox_only = store
            .conversations(&ConversationQuery {
                folder: "Inbox".to_string(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(inbox_only.total, 2);

        let searched = store
            .conversations(&ConversationQuery {
                q: "kitchen".to_string(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(searched.total, 1);
        assert_eq!(searched.items[0].thread, "t1");

        let from = store
            .conversations(&ConversationQuery {
                from: "bob".to_string(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(from.total, 1);
        assert_eq!(from.items[0].thread, "t2");

        let other_year = store
            .conversations(&ConversationQuery {
                year: 2025,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(other_year.total, 0);

        let flat = store
            .conversations(&ConversationQuery {
                flat: true,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(flat.total, 4, "one item per held message");
        assert_eq!(flat.items.len(), 4);
        assert!(flat.items.iter().all(|item| item.count == 1));

        let page = store
            .conversations(&ConversationQuery {
                offset: 1,
                limit: 1,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(page.total, 3);
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].thread, "t2");
    }

    #[test]
    fn message_detail_links_attachments_and_thread() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 2);
        let base = day(2026, 200);
        let mut first = message(inbox, 1, "t1", "Quote", "Alice", "alice@example", base);
        first.attachments.push(NewAttachment {
            part_path: "2.3".to_string(),
            name: "quote-v2.pdf".to_string(),
            mime: "application/pdf".to_string(),
            size: 217_088,
            blake3: "af12".to_string(),
            inline: false,
        });
        first.events.push(NewEvent {
            title: "Kitchen start".to_string(),
            starts: base + 3_600,
            ends: Some(base + 7_200),
            all_day: false,
            location: "12 Orchard Road".to_string(),
        });
        let id = insert(&mut store, &first);
        let reply = insert(
            &mut store,
            &message(
                inbox,
                2,
                "t1",
                "Re: Quote",
                "Alice",
                "alice@example",
                base - 60,
            ),
        );

        let stored = store.message(id).unwrap().unwrap();
        assert_eq!(stored.subject, "Quote");
        assert_eq!(stored.folder, "Inbox");
        assert_eq!(stored.from.addr, "alice@example");
        assert_eq!(stored.to, vec![owner()]);
        assert_eq!(stored.attachments.len(), 1);
        assert_eq!(stored.attachments[0].part_path, "2.3");
        assert_eq!(stored.thread_ids, vec![id, reply]);
        assert!(!stored.pending_delete);
        assert_eq!(
            store.raw_message(id).unwrap().unwrap(),
            b"raw message".to_vec()
        );

        let attachment = store.attachment(stored.attachments[0].id).unwrap().unwrap();
        assert_eq!(attachment.message_id, id);
        assert_eq!(attachment.name, "quote-v2.pdf");

        store
            .stage_deletes(&DeleteSelector::MessageIds(vec![id]))
            .unwrap();
        assert!(store.message(id).unwrap().unwrap().pending_delete);
        assert_eq!(store.pending_deletes().unwrap().count, 1);

        assert!(
            store
                .update_flags(inbox, 1, FLAG_SEEN | FLAG_FLAGGED)
                .unwrap()
        );
        assert_eq!(
            store.message(id).unwrap().unwrap().flags,
            FLAG_SEEN | FLAG_FLAGGED
        );
        assert!(!store.update_flags(inbox, 99, FLAG_SEEN).unwrap());

        let events = store.events(base, base + 86_400).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].source, "Quote");
        assert_eq!(events[0].location, "12 Orchard Road");
    }

    #[test]
    fn people_group_addresses_and_merge() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 2);
        let base = day(2026, 100);
        let mut first = message(inbox, 1, "t1", "One", "Alice Chen", "alice@example", base);
        first.cc = vec![Person {
            name: "Bob".to_string(),
            addr: "bob@example".to_string(),
        }];
        first.attachments.push(NewAttachment {
            part_path: "1".to_string(),
            name: "photo.jpg".to_string(),
            mime: "image/jpeg".to_string(),
            size: 100,
            blake3: "ff".to_string(),
            inline: false,
        });
        first.has_attachments = true;
        insert(&mut store, &first);
        insert(
            &mut store,
            &message(
                inbox,
                2,
                "t1",
                "Two",
                "Alice Chen",
                "ALICE@example",
                base - 100,
            ),
        );

        let people = store.people("", "count").unwrap();
        assert_eq!(people.len(), 2, "the owner is not a person");
        let alice = people
            .iter()
            .find(|person| person.key.eq_ignore_ascii_case("alice@example"))
            .unwrap();
        assert_eq!(alice.count, 2);
        assert_eq!(alice.attachments, 1);
        assert_eq!(
            alice.addrs.len(),
            1,
            "a spelling difference is the same address, not a second one"
        );

        let bob = people
            .iter()
            .find(|person| person.key.eq_ignore_ascii_case("bob@example"))
            .unwrap();
        assert_eq!(bob.count, 1);

        let detail = store.person("alice@example").unwrap().unwrap();
        assert_eq!(detail.per_year.len(), 1);
        assert_eq!(detail.per_year[0].year, 2026);
        assert_eq!(detail.per_year[0].count, 2);
        assert!(
            detail
                .often_with
                .iter()
                .any(|link| link.key.eq_ignore_ascii_case("bob@example"))
        );

        store
            .merge_people(&["alice@example".to_string(), "bob@example".to_string()])
            .unwrap();
        let people = store.people("", "count").unwrap();
        assert_eq!(people.len(), 1);
        assert_eq!(people[0].addrs.len(), 2);
        assert_eq!(people[0].count, 3);
        assert_eq!(store.counts().unwrap().people, 1);
        assert!(store.person("bob@example").unwrap().is_some());

        let filtered = store.people("alice", "name").unwrap();
        assert_eq!(filtered.len(), 1);
    }

    #[test]
    fn attachments_filter_and_sort() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 2);
        let base = day(2026, 50);
        let mut first = message(inbox, 1, "t1", "Plans", "Alice", "alice@example", base);
        first.has_attachments = true;
        first.attachments = vec![
            NewAttachment {
                part_path: "1".to_string(),
                name: "quote.pdf".to_string(),
                mime: "application/pdf".to_string(),
                size: 900,
                blake3: "a".to_string(),
                inline: false,
            },
            NewAttachment {
                part_path: "2".to_string(),
                name: "layout.png".to_string(),
                mime: "image/png".to_string(),
                size: 1_200,
                blake3: "b".to_string(),
                inline: false,
            },
            NewAttachment {
                part_path: "3".to_string(),
                name: "inline.gif".to_string(),
                mime: "image/gif".to_string(),
                size: 50,
                blake3: "c".to_string(),
                inline: true,
            },
        ];
        insert(&mut store, &first);

        let all = store.attachments(&AttachmentQuery::default()).unwrap();
        assert_eq!(all.total, 2, "inline images are never listed");

        let images = store
            .attachments(&AttachmentQuery {
                kind: "image".to_string(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(images.total, 1);
        assert_eq!(images.items[0].name, "layout.png");
        assert!(images.items[0].has_thumb);

        let pdfs = store
            .attachments(&AttachmentQuery {
                kind: "pdf".to_string(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(pdfs.total, 1);
        assert!(!pdfs.items[0].has_thumb);

        let by_size = store
            .attachments(&AttachmentQuery {
                sort: "size".to_string(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(by_size.items[0].name, "layout.png");

        let by_sender = store
            .attachments(&AttachmentQuery {
                from: "alice".to_string(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(by_sender.total, 2);
    }

    #[test]
    fn subscriptions_group_by_list_and_sender() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 2);
        let base = day(2026, 100);
        let mut news = message(
            inbox,
            1,
            "t1",
            "Daily brief",
            "The Daily Brief",
            "news@dailybrief.example",
            base,
        );
        news.list_id = "dailybrief.example".to_string();
        news.list_unsubscribe =
            "<mailto:u@dailybrief.example>, <https://example/unsub>".to_string();
        insert(&mut store, &news);
        let mut older = message(
            inbox,
            2,
            "t2",
            "Another brief",
            "The Daily Brief",
            "briefs@dailybrief.example",
            base - 100,
        );
        older.list_id = "dailybrief.example".to_string();
        insert(&mut store, &older);
        let mut bank = message(
            inbox,
            3,
            "t3",
            "Statement",
            "Northway Bank",
            "statements@northway.example",
            base - 200,
        );
        bank.list_unsubscribe = "<https://northway.example/unsub>".to_string();
        insert(&mut store, &bank);
        insert(
            &mut store,
            &message(
                inbox,
                4,
                "t4",
                "Hello",
                "Alice",
                "alice@example",
                base - 300,
            ),
        );

        let subscriptions = store.subscriptions("space").unwrap();
        assert_eq!(
            subscriptions.len(),
            2,
            "a sender with no list headers is not a subscription"
        );
        assert!(
            subscriptions
                .iter()
                .any(|sub| sub.key == "statements@northway.example")
        );
        let brief = subscriptions
            .iter()
            .find(|sub| sub.key == "dailybrief.example")
            .unwrap();
        assert_eq!(brief.count, 2);
        assert_eq!(brief.addr, "news@dailybrief.example");
        assert_eq!(
            brief.unsubscribe_url.as_deref(),
            Some("https://example/unsub")
        );
        assert!(!brief.pending_delete);

        // The subscription view sends its key, which is the List-ID, so every
        // sender address on the list is staged together.
        let outcome = store
            .stage_deletes(&DeleteSelector::Sender("dailybrief.example".to_string()))
            .unwrap();
        assert_eq!(outcome.added, 2);
        assert!(
            store
                .subscriptions("space")
                .unwrap()
                .iter()
                .find(|sub| sub.key == "dailybrief.example")
                .unwrap()
                .pending_delete
        );
        store
            .unstage_deletes(&DeleteSelector::Sender("dailybrief.example".to_string()))
            .unwrap();
        assert!(
            !store
                .subscriptions("space")
                .unwrap()
                .iter()
                .find(|sub| sub.key == "dailybrief.example")
                .unwrap()
                .pending_delete
        );
    }

    #[test]
    fn events_are_bounded_by_start() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 1);
        let base = day(2026, 200);
        let mut invite = message(
            inbox,
            1,
            "t1",
            "Flight to Oslo",
            "Air Nord",
            "bookings@airnord.example",
            base,
        );
        invite.events = vec![
            NewEvent {
                title: "Flight to Oslo".to_string(),
                starts: base,
                ends: Some(base + 3_600),
                all_day: false,
                location: "Gate B12".to_string(),
            },
            NewEvent {
                title: "Old flight".to_string(),
                starts: day(2025, 10),
                ends: None,
                all_day: true,
                location: String::new(),
            },
        ];
        insert(&mut store, &invite);

        let events = store.events(day(2026, 0), day(2027, 0)).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].title, "Flight to Oslo");
        assert_eq!(events[0].source, "Flight to Oslo");
        assert_eq!(events[0].ends, Some(base + 3_600));

        let open_ended = store.events(0, 0).unwrap();
        assert_eq!(open_ended.len(), 2);
    }

    #[test]
    fn storage_groups_by_sender_year_folder_and_size() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 2);
        let sent = add_folder(&mut store, "Sent", "sent", 1);
        let base = day(2026, 100);
        let mut first = message(inbox, 1, "t1", "Small", "Alice", "alice@example", base);
        first.size = 9_000;
        first.attachments.push(NewAttachment {
            part_path: "1".to_string(),
            name: "a.pdf".to_string(),
            mime: "application/pdf".to_string(),
            size: 100,
            blake3: "a".to_string(),
            inline: false,
        });
        let first_id = insert(&mut store, &first);
        let mut second = message(sent, 2, "t2", "Large", "Maria", OWNER_ADDR, day(2025, 10));
        second.size = 500;
        insert(&mut store, &second);

        let by_sender = store.storage("sender").unwrap();
        assert_eq!(by_sender.messages, 2);
        assert_eq!(by_sender.attachments, 1);
        assert_eq!(by_sender.rows.len(), 2);
        assert_eq!(by_sender.rows[0].label, "Alice");

        let by_year = store.storage("year").unwrap();
        assert_eq!(by_year.rows.len(), 2);
        assert!(by_year.rows.iter().any(|row| row.key == "2026"));

        let by_folder = store.storage("folder").unwrap();
        assert_eq!(by_folder.rows.len(), 2);
        assert!(by_folder.rows.iter().any(|row| row.key == "Inbox"));

        store
            .stage_deletes(&DeleteSelector::MessageIds(vec![first_id]))
            .unwrap();
        let largest = store.storage("largest").unwrap();
        assert_eq!(largest.rows[0].key, first_id.to_string());
        assert!(largest.rows[0].pending_delete);
        assert_eq!(store.pending_deletes().unwrap().bytes, 9_000);
    }

    #[test]
    fn staged_deletes_stage_unstage_and_commit() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 3);
        let base = day(2026, 100);
        let mut spam_one = message(inbox, 1, "t1", "Offer", "Spam", "spam@example", base);
        spam_one.attachments.push(NewAttachment {
            part_path: "1".to_string(),
            name: "a.pdf".to_string(),
            mime: "application/pdf".to_string(),
            size: 10,
            blake3: "a".to_string(),
            inline: false,
        });
        let spam_one_id = insert(&mut store, &spam_one);
        insert(
            &mut store,
            &message(
                inbox,
                2,
                "t1",
                "Another offer",
                "Spam",
                "spam@example",
                base - 100,
            ),
        );
        insert(
            &mut store,
            &message(
                inbox,
                3,
                "t2",
                "Old rent",
                "Landlord",
                "landlord@example",
                base - 200,
            ),
        );
        store.mark_left(inbox, &[1, 2], base + 10).unwrap();

        let staged = store
            .stage_deletes(&DeleteSelector::MessageIds(vec![spam_one_id]))
            .unwrap();
        assert_eq!(staged.added, 1);
        assert_eq!(staged.count, 1);

        let staged = store
            .stage_deletes(&DeleteSelector::Sender("spam@example".to_string()))
            .unwrap();
        assert_eq!(staged.added, 1, "the other spam message was not staged");
        assert_eq!(staged.count, 2);

        let staged = store
            .stage_deletes(&DeleteSelector::Left {
                folder: String::new(),
                year: 0,
            })
            .unwrap();
        assert_eq!(staged.count, 3);

        let removed = store
            .unstage_deletes(&DeleteSelector::Sender("spam@example".to_string()))
            .unwrap();
        assert_eq!(removed.count, 1, "only the left message remains staged");
        let removed = store
            .unstage_deletes(&DeleteSelector::Left {
                folder: String::new(),
                year: 0,
            })
            .unwrap();
        assert_eq!(removed.count, 0);

        store
            .stage_deletes(&DeleteSelector::MessageIds(vec![spam_one_id]))
            .unwrap();
        let identity = store.message_identity(spam_one_id).unwrap().unwrap();
        assert_eq!(identity.0, inbox);
        assert_eq!(store.delete_messages(&[spam_one_id]).unwrap(), 1);
        assert!(store.message(spam_one_id).unwrap().is_none());
        assert_eq!(store.attachments_of(spam_one_id).unwrap().len(), 0);
        assert_eq!(store.pending_deletes().unwrap().count, 0);

        store
            .tombstone(identity.0, identity.1, &identity.2)
            .unwrap();
        let mut again = message(
            inbox,
            identity.1,
            "t1",
            "Offer",
            "Spam",
            "spam@example",
            base,
        );
        again.message_id = identity.2;
        assert!(store.insert_message(&again).unwrap().is_none());
    }

    #[test]
    fn left_list_filters_folder_and_year() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 2);
        let archive = add_folder(&mut store, "Archive", "archive", 1);
        let base = day(2026, 100);
        let first = insert(
            &mut store,
            &message(
                inbox,
                1,
                "t1",
                "Notice",
                "Landlord",
                "landlord@example",
                base,
            ),
        );
        let second = insert(
            &mut store,
            &message(
                archive,
                2,
                "t2",
                "Old plan",
                "Dev",
                "dev@example",
                day(2025, 20),
            ),
        );
        store.mark_left(inbox, &[], base + 50).unwrap();
        store.mark_left(archive, &[], day(2025, 25)).unwrap();

        let all = store.left(&LeftQuery::default()).unwrap();
        assert_eq!(all.total, 2);
        assert_eq!(all.items[0].id, first, "newest departure first");

        let by_folder = store
            .left(&LeftQuery {
                folder: "Archive".to_string(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(by_folder.total, 1);
        assert_eq!(by_folder.items[0].id, second);

        let by_year = store
            .left(&LeftQuery {
                year: 2025,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(by_year.total, 1);
        assert_eq!(by_year.items[0].subject, "Old plan");

        // A filtered "delete all" stages only what the person is looking at.
        let staged = store
            .stage_deletes(&DeleteSelector::Left {
                folder: "Archive".to_string(),
                year: 2025,
            })
            .unwrap();
        assert_eq!(staged.added, 1);
        assert_eq!(store.pending_deletes().unwrap().message_ids, vec![second]);
        store.clear_pending_deletes().unwrap();
        assert_eq!(store.pending_deletes().unwrap().count, 0);
    }

    #[test]
    fn status_counts_cover_every_table() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 1);
        let mut first = message(
            inbox,
            1,
            "t1",
            "One",
            "Alice",
            "alice@example",
            day(2026, 10),
        );
        first.has_attachments = true;
        first.attachments.push(NewAttachment {
            part_path: "1".to_string(),
            name: "a.pdf".to_string(),
            mime: "application/pdf".to_string(),
            size: 10,
            blake3: "a".to_string(),
            inline: false,
        });
        first.events.push(NewEvent {
            title: "Event".to_string(),
            starts: day(2026, 11),
            ends: None,
            all_day: false,
            location: String::new(),
        });
        insert(&mut store, &first);
        store.mark_left(inbox, &[], day(2026, 20)).unwrap();

        let counts = store.counts().unwrap();
        assert_eq!(
            counts,
            Counts {
                messages: 1,
                attachments: 1,
                folders: 1,
                people: 1,
                left: 1,
                events: 1,
                skipped: 0,
            }
        );
    }

    #[test]
    fn skipped_large_messages_are_recorded_once_and_counted() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 1);
        store
            .record_skipped(inbox, &[(7, 70_000_000)], 100)
            .unwrap();
        store
            .record_skipped(inbox, &[(7, 70_000_001), (8, 80_000_000)], 200)
            .unwrap();
        assert_eq!(store.counts().unwrap().skipped, 2);
    }

    #[test]
    fn a_sync_batch_saves_mail_skips_and_mark_together_without_moving_back() {
        let mut store = seeded_store();
        let inbox = add_folder(&mut store, "Inbox", "inbox", 1);
        let first = message(
            inbox,
            1,
            "t1",
            "Hello",
            "Alice",
            "alice@example",
            day(2026, 100),
        );
        let ids = store
            .save_sync_batch(inbox, &[first], &[(2, 70_000_000)], 5, 100)
            .unwrap();
        assert_eq!(ids.iter().filter(|id| id.is_some()).count(), 1);
        assert_eq!(store.counts().unwrap().messages, 1);
        assert_eq!(store.counts().unwrap().skipped, 1);
        assert_eq!(store.folder("Inbox").unwrap().unwrap().last_uid, 5);

        store.save_sync_batch(inbox, &[], &[], 3, 200).unwrap();
        assert_eq!(
            store.folder("Inbox").unwrap().unwrap().last_uid,
            5,
            "a later group with an earlier mark must not move it backwards"
        );
    }

    #[test]
    fn year_boundaries_are_utc() {
        assert_eq!(year_bounds(1970).0, 0);
        assert_eq!(year_bounds(2026).0, 1_767_225_600);
        assert_eq!(year_bounds(2026).1, year_bounds(2027).0);
        assert!(year_bounds_of(0).is_none());
        assert!(year_bounds_of(2026).is_some());
    }

    #[test]
    fn unsubscribe_skips_mailto() {
        assert_eq!(
            unsubscribe_http("<mailto:leave@example>, <https://example/out>").as_deref(),
            Some("https://example/out")
        );
        assert_eq!(unsubscribe_http("<mailto:leave@example>"), None);
        assert_eq!(unsubscribe_http(""), None);
    }
}

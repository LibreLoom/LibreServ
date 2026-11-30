//! Per-form answer storage in SQLite.
//!
//! Each `.lunaform` file owns one hidden sidecar next to it:
//! `.name.lunaform.responses.sqlite` (or `{disk}.responses.sqlite` for a
//! private form). The database is the source of truth for answers; the old
//! append-only JSONL family is not read or written anymore.
//!
//! Schema:
//!
//! - `responses(id, edit_hash, sent_at, changed_at, deleted, payment_id)` —
//!   `payment_id` ties a paid response to its Stripe payment and is unique
//!   when set, so one payment can save only one response.
//! - `answers(response_id, question_id, value)` — `value` is the answer as
//!   JSON text (scalar or array), so the existing form validation and the
//!   client keep their value shapes.
//! - `form_meta(id = 1, revision)` — bumped on every write; the editor uses
//!   it to refuse a stale save instead of overwriting answers that arrived
//!   while someone was editing.
//! - `counters(question_id, last)` — the last number handed out to each
//!   auto-numbered question. Only ever moves up: deleting responses or
//!   clearing the form does not lower it, so a number never repeats.
//!
//! The file is authoritative, so it is safe to copy only through
//! [`snapshot_db`] (or the SQLite backup API on the caller's side). A raw
//! copy of an open database can catch a hot journal.

use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use serde_json::{Map, Value};

use crate::drives::layout::Layout;

/// Current schema version; stored in `PRAGMA user_version`. Version 2 added
/// the `counters` table; version 3 adds `responses.payment_id`. There are no
/// migrations, so a sidecar written by an older version is not upgraded.
const SCHEMA_VERSION: i64 = 3;

/// Largest database the browser editor will load. The API can still read a
/// larger form page by page; this limit only protects the whole-file editor.
pub const MAX_EDITOR_BYTES: u64 = 16 * 1024 * 1024;

/// Most response ids one `delete_many` call accepts.
pub const MAX_DELETE_MANY: usize = 500;

/// True when the name is Luna's own private-item disk name.
fn is_private_disk_name(name: &str) -> bool {
    Layout::is_luna_name(name)
}

/// The sidecar path for a form at a known on-disk path. No drive root is
/// needed for an ordinary (non-trash) form.
pub fn db_path_for(form_path: &Path) -> Option<PathBuf> {
    let name = form_path.file_name()?.to_str()?;
    if is_private_disk_name(name) {
        return Some(form_path.with_file_name(format!("{name}.responses.sqlite")));
    }
    let dot = name.rfind('.')?;
    if !name[dot..].eq_ignore_ascii_case(crate::api::forms::FORM_FILE_SUFFIX) {
        return None;
    }
    let stem = &name[..dot];
    Some(
        form_path
            .parent()?
            .join(format!(".{stem}.lunaform.responses.sqlite")),
    )
}

/// The sidecar path including the trash-root case. A form at the top of the
/// trash keeps its answers beside its Luna-owned files folder, not as a
/// visible sibling.
pub fn db_path_for_root(root: &Path, form_path: &Path) -> Option<PathBuf> {
    let visible = db_path_for(form_path)?;
    // A private form's sidecar is already named after its Luna-owned disk
    // name and follows the item; the trash-root rewrite below is only for
    // ordinary visible forms.
    if form_path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(is_private_disk_name)
    {
        return Some(visible);
    }
    let layout = Layout::detect(root)?;
    let in_trash_root = form_path
        .parent()
        .and_then(|p| p.file_name())
        .is_some_and(|n| n.to_str() == Some(layout.trash_name().as_str()));
    if !in_trash_root {
        return Some(visible);
    }
    let dir = crate::api::forms::files_dir_for(root, form_path)?;
    let mut name = dir.file_name()?.to_os_string();
    name.push(".responses.sqlite");
    Some(dir.with_file_name(name))
}

/// Remove the database and every SQLite sidecar it may have left behind.
pub fn remove_db_files(path: &Path) {
    remove_live_db_files(path);
    let mut backup = path.as_os_str().to_os_string();
    backup.push(".bak");
    let _ = std::fs::remove_file(PathBuf::from(backup));
}

/// The live database and its journal files, leaving the editor's `.bak`
/// restore point alone.
fn remove_live_db_files(path: &Path) {
    let _ = std::fs::remove_file(path);
    remove_journal_files(path);
}

fn remove_journal_files(path: &Path) {
    for suffix in ["-journal", "-wal", "-shm"] {
        let mut side = path.as_os_str().to_os_string();
        side.push(suffix);
        let _ = std::fs::remove_file(PathBuf::from(side));
    }
}

/// Move the database and any hot journal with it. Used by rename/move/trash.
pub fn move_db_files(from: &Path, to: &Path) {
    for suffix in ["", "-journal", "-wal", "-shm", ".bak"] {
        let mut a = from.as_os_str().to_os_string();
        let mut b = to.as_os_str().to_os_string();
        a.push(suffix);
        b.push(suffix);
        let (a, b) = (PathBuf::from(a), PathBuf::from(b));
        if a != b
            && std::fs::symlink_metadata(&a).is_ok()
            && let Err(e) = crate::files::rename_noreplace(&a, &b)
        {
            tracing::warn!(
                from = %a.display(),
                to = %b.display(),
                error = %e,
                "form answers did not follow the form"
            );
        }
    }
}

/// A consistent copy of a form database. `VACUUM INTO` opens the source
/// read-only and writes a complete database, so a hot journal or an active
/// writer cannot leave the copy torn. The destination must not exist.
pub fn snapshot_db(src: &Path, dest: &Path) -> Result<()> {
    if std::fs::symlink_metadata(src)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(anyhow!("form answers database is a symlink"));
    }
    if std::fs::symlink_metadata(dest).is_ok() {
        std::fs::remove_file(dest).with_context(|| format!("remove {}", dest.display()))?;
    }
    // Read-write first so SQLite can recover a hot journal left by a crash.
    // A genuinely read-only drive falls back to a read-only connection; the
    // destination is always a new file.
    let conn = Connection::open_with_flags(
        src,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
            | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX
            | rusqlite::OpenFlags::SQLITE_OPEN_URI,
    )
    .or_else(|_| {
        Connection::open_with_flags(
            src,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX
                | rusqlite::OpenFlags::SQLITE_OPEN_URI,
        )
    })
    .with_context(|| format!("open form answers {}", src.display()))?;
    conn.busy_timeout(Duration::from_secs(10))?;
    let dest = dest.to_string_lossy();
    conn.execute("VACUUM INTO ?1", params![dest.as_ref()])
        .with_context(|| format!("snapshot form answers to {dest}"))?;
    Ok(())
}

/// Bytes of the database file itself, or 0 when it does not exist yet.
pub fn db_bytes(path: &Path) -> u64 {
    std::fs::symlink_metadata(path)
        .map(|m| if m.is_file() { m.len() } else { 0 })
        .unwrap_or(0)
}

/// Bytes in the editor's previous-version restore point, if one exists.
pub fn backup_bytes(path: &Path) -> u64 {
    let mut backup = path.as_os_str().to_os_string();
    backup.push(".bak");
    db_bytes(Path::new(&backup))
}

/// Bytes the database is actually using, not counting pages SQLite has
/// already freed. Deleting answers lowers this, so a form that clears spam
/// can accept new answers again even before the file itself shrinks.
pub fn live_bytes(path: &Path) -> u64 {
    if !path.is_file() {
        return 0;
    }
    let Ok(conn) = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return db_bytes(path);
    };
    let _ = conn.busy_timeout(Duration::from_secs(2));
    let page_count: i64 = conn
        .pragma_query_value(None, "page_count", |row| row.get(0))
        .unwrap_or(0);
    let freelist: i64 = conn
        .pragma_query_value(None, "freelist_count", |row| row.get(0))
        .unwrap_or(0);
    let page_size: i64 = conn
        .pragma_query_value(None, "page_size", |row| row.get(0))
        .unwrap_or(0);
    if page_count <= 0 || page_size <= 0 {
        return db_bytes(path);
    }
    let live_pages = page_count.saturating_sub(freelist).max(0) as u64;
    live_pages.saturating_mul(page_size as u64)
}

/// Read a consistent copy of the database into memory. Used by the browser
/// editor, which is capped at [`MAX_EDITOR_BYTES`].
pub fn read_snapshot(src: &Path) -> Result<Vec<u8>> {
    let dir = src.parent().unwrap_or_else(|| Path::new("."));
    let tmp = dir.join(format!(
        ".luna-{}-answers-snapshot.sqlite",
        uuid::Uuid::new_v4().simple()
    ));
    let result = (|| {
        snapshot_db(src, &tmp)?;
        std::fs::read(&tmp).context("read form answers snapshot")
    })();
    let _ = std::fs::remove_file(&tmp);
    result
}

/// Validate an editor upload, set its revision, and install it over the live
/// database. The old database is kept as `<db>.bak` for a restore action.
/// The caller holds the per-form lock.
pub fn install_upload(dest: &Path, bytes: &[u8], revision: i64) -> Result<()> {
    if std::fs::symlink_metadata(dest)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(anyhow!("form answers database is a symlink"));
    }
    let dir = dest.parent().unwrap_or_else(|| Path::new("."));
    let tmp = dir.join(format!(
        ".luna-{}-answers-upload.sqlite",
        uuid::Uuid::new_v4().simple()
    ));
    let mut temp = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&tmp)
        .with_context(|| format!("write {}", tmp.display()))?;
    temp.write_all(bytes)
        .with_context(|| format!("write {}", tmp.display()))?;
    temp.sync_all()
        .with_context(|| format!("sync {}", tmp.display()))?;
    let checked = (|| -> Result<()> {
        let conn = Connection::open(&tmp).with_context(|| "open uploaded answers database")?;
        conn.busy_timeout(Duration::from_secs(5))?;
        let integrity: String = conn
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))
            .unwrap_or_default();
        if integrity != "ok" {
            return Err(anyhow!("uploaded answers database failed integrity_check"));
        }
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap_or(0);
        if version > SCHEMA_VERSION {
            return Err(anyhow!("uploaded answers database is newer than this Luna"));
        }
        let orphan: Option<String> = conn
            .query_row("PRAGMA foreign_key_check", [], |row| row.get(0))
            .optional()?;
        if orphan.is_some() {
            return Err(anyhow!("uploaded answers database has orphaned answers"));
        }
        for (table, required) in [
            (
                "responses",
                &["id", "edit_hash", "sent_at", "changed_at", "deleted"][..],
            ),
            ("answers", &["response_id", "question_id", "value"][..]),
        ] {
            let mut stmt = conn
                .prepare(&format!("PRAGMA table_info({table})"))
                .with_context(|| format!("inspect {table}"))?;
            let cols: Vec<String> = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .with_context(|| format!("read {table} columns"))?
                .collect::<std::result::Result<_, _>>()?;
            if cols.is_empty() {
                return Err(anyhow!("uploaded answers database has no {table} table"));
            }
            let kind: Option<String> = conn
                .query_row(
                    "SELECT type FROM sqlite_master WHERE name = ?1",
                    params![table],
                    |row| row.get(0),
                )
                .optional()?;
            if kind.as_deref() != Some("table") {
                return Err(anyhow!("uploaded answers database has no {table} table"));
            }
            for col in required {
                if !cols.iter().any(|c| c == col) {
                    return Err(anyhow!(
                        "uploaded answers database is missing {table}.{col}"
                    ));
                }
            }
        }
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS form_meta (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                revision INTEGER NOT NULL
            );
            INSERT OR IGNORE INTO form_meta (id, revision) VALUES (1, 0);",
        )?;
        // Creates any table an older upload lacks (such as `counters`).
        init_schema(&conn)?;
        conn.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        conn.execute(
            "UPDATE form_meta SET revision = ?1 WHERE id = 1",
            params![revision],
        )?;
        conn.pragma_update(None, "journal_mode", "DELETE")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        Ok(())
    })();
    if let Err(e) = checked {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    if dest.is_file() {
        let mut backup = dest.as_os_str().to_os_string();
        backup.push(".bak");
        let backup = PathBuf::from(backup);
        let _ = std::fs::remove_file(&backup);
        if let Err(e) = snapshot_db(dest, &backup) {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
    }
    // Rename over the old database in one step. Do not unlink it first:
    // a failed rename must leave the previous answers in place.
    remove_journal_files(dest);
    if let Err(e) = std::fs::rename(&tmp, dest) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e).with_context(|| format!("install {}", dest.display()));
    }
    Ok(())
}

/// One stored response, latest state.
#[derive(Debug, Clone)]
pub struct StoredResponse {
    pub id: String,
    pub edit_hash: String,
    pub sent_at: i64,
    pub changed_at: i64,
    pub answers: Map<String, Value>,
    /// The Stripe payment behind a paid response, or `None` for a free one.
    /// Guest-facing lookups (`respond_lookup_inner`) must strip this field.
    pub payment_id: Option<String>,
}

/// A response as the API returns it: no edit hash, `sent_at` kept separate
/// from the last change time.
pub fn response_json(rec: &StoredResponse) -> Value {
    serde_json::json!({
        "v": 1,
        "id": rec.id,
        "at": rec.changed_at,
        "sent_at": rec.sent_at,
        "answers": Value::Object(rec.answers.clone()),
        "payment_id": rec.payment_id,
    })
}

/// What [`FormStore::insert_paid`] did with a paid submission.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InsertPaid {
    /// The response was written.
    Inserted,
    /// A response already exists for this payment, so nothing was written.
    /// Holds that response's id.
    AlreadySaved(String),
}

/// One value's count in a form summary.
#[derive(Debug, Clone)]
pub struct SummaryValue {
    pub value: Value,
    pub count: u64,
}

/// Per-question summary returned to the Responses tab.
#[derive(Debug, Clone)]
pub struct QuestionSummary {
    pub question_id: String,
    pub answered: u64,
    pub values: Vec<SummaryValue>,
}

/// Longest text search the store runs. Longer input is cut to this many
/// characters so one request cannot build a huge LIKE pattern.
pub const MAX_SEARCH_CHARS: usize = 200;

/// Most column filters one listing applies. Any beyond this are ignored.
pub const MAX_COLUMN_FILTERS: usize = 10;

/// How a column filter compares one answer with its text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilterOp {
    /// The answer is exactly this text. Case and spacing matter.
    Equals,
    /// The answer contains this text, ignoring ASCII case.
    Contains,
}

/// Search and filter terms for the Responses list. The default filter
/// matches every live response.
#[derive(Debug, Clone, Default)]
pub struct ResponseFilter {
    /// Matches when any answer contains this text, ignoring ASCII case.
    pub text: Option<String>,
    /// Each entry needs an answer to `question_id` that passes its op.
    pub column: Vec<(String, FilterOp, String)>,
    /// Inclusive lower bound on `sent_at` (unix seconds).
    pub from: Option<i64>,
    /// Inclusive upper bound on `sent_at` (unix seconds).
    pub to: Option<i64>,
}

pub struct FormStore {
    conn: Connection,
}

impl FormStore {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("create {}", parent.display()))?;
        }
        // SQLite follows symlinks. A planted sidecar would otherwise let a
        // writer redirect reads or writes outside the form's folder.
        for suffix in ["", "-journal", "-wal", "-shm"] {
            let mut side = path.as_os_str().to_os_string();
            side.push(suffix);
            if let Ok(meta) = std::fs::symlink_metadata(PathBuf::from(side))
                && meta.file_type().is_symlink()
            {
                return Err(anyhow!("form answers sidecar is a symlink"));
            }
        }
        let conn = Connection::open(path)
            .with_context(|| format!("open form answers {}", path.display()))?;
        conn.busy_timeout(Duration::from_secs(5))?;
        // The journal mode is persistent and set when the database is made
        // or replaced; changing it on every read would take a write lock.
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.pragma_update(None, "cache_size", -4096i64)?;
        // Only effective before the first table exists; a database created
        // without it still works, and `clear` falls back to a full VACUUM.
        let _ = conn.pragma_update(None, "auto_vacuum", "INCREMENTAL");
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap_or(0);
        if version > SCHEMA_VERSION {
            return Err(anyhow!(
                "form answers database is newer than this Luna (version {version})"
            ));
        }
        if version < SCHEMA_VERSION {
            init_schema(&conn)?;
            conn.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        }
        Ok(Self { conn })
    }

    /// Open an existing database for reading only. A read-only drive still
    /// lets people see answers; nothing here changes the file or its journal.
    pub fn open_read(path: &Path) -> Result<Self> {
        if std::fs::symlink_metadata(path)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err(anyhow!("form answers database is a symlink"));
        }
        // Read-write first so a hot journal from a crash can recover; a
        // genuinely read-only drive falls back to read-only.
        let conn = Connection::open_with_flags(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .or_else(|_| {
            Connection::open_with_flags(
                path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                    | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
        })
        .with_context(|| format!("open form answers {}", path.display()))?;
        conn.busy_timeout(Duration::from_secs(5))?;
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap_or(0);
        if version > SCHEMA_VERSION {
            return Err(anyhow!(
                "form answers database is newer than this Luna (version {version})"
            ));
        }
        let _ = conn.pragma_update(None, "foreign_keys", "ON");
        Ok(Self { conn })
    }

    pub fn revision(&self) -> Result<i64> {
        self.conn
            .query_row("SELECT revision FROM form_meta WHERE id = 1", [], |row| {
                row.get(0)
            })
            .context("read form answers revision")
    }

    pub fn live_count(&self) -> Result<u64> {
        let n: i64 = self
            .conn
            .query_row(
                "SELECT COUNT(*) FROM responses WHERE deleted = 0",
                [],
                |row| row.get(0),
            )
            .context("count form answers")?;
        Ok(n as u64)
    }

    /// The live response a presented edit secret identifies, or `None`.
    pub fn find_by_edit_hash(&self, hash: &str) -> Result<Option<String>> {
        self.conn
            .query_row(
                "SELECT id FROM responses
                 WHERE edit_hash = ?1 AND deleted = 0
                 ORDER BY sent_at, id LIMIT 1",
                params![hash],
                |row| row.get(0),
            )
            .optional()
            .context("find edited form answer")
    }

    /// The live or soft-deleted response id that a Stripe payment saved, or
    /// `None`. A soft-deleted row still holds its payment id, because the
    /// unique index covers every row.
    pub fn find_by_payment(&self, payment_id: &str) -> Result<Option<String>> {
        response_for_payment(&self.conn, payment_id)
    }

    /// One live response by id, or `None` when it was deleted.
    pub fn get(&self, id: &str) -> Result<Option<StoredResponse>> {
        let head: Option<(String, String, i64, i64, Option<String>)> = self
            .conn
            .query_row(
                "SELECT id, edit_hash, sent_at, changed_at, payment_id FROM responses
                 WHERE id = ?1 AND deleted = 0",
                params![id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .optional()
            .context("read form answer")?;
        let Some((id, edit_hash, sent_at, changed_at, payment_id)) = head else {
            return Ok(None);
        };
        Ok(Some(StoredResponse {
            answers: self.answers_for(&id)?,
            id,
            edit_hash,
            sent_at,
            changed_at,
            payment_id,
        }))
    }

    /// A page of live responses, first sent first. `offset` is a plain row
    /// offset; the response list is append-mostly, so it is stable enough
    /// and keeps the API simple.
    pub fn page(&self, offset: usize, limit: usize) -> Result<Vec<StoredResponse>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, edit_hash, sent_at, changed_at, payment_id FROM responses
                 WHERE deleted = 0
                 ORDER BY sent_at, id
                 LIMIT ?1 OFFSET ?2",
            )
            .context("prepare form answer page")?;
        let rows = stmt
            .query_map(params![limit as i64, offset as i64], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            })
            .context("read form answer page")?;
        let mut out = Vec::new();
        for row in rows {
            let (id, edit_hash, sent_at, changed_at, payment_id) = row?;
            out.push(StoredResponse {
                answers: self.answers_for(&id)?,
                id,
                edit_hash,
                sent_at,
                changed_at,
                payment_id,
            });
        }
        Ok(out)
    }

    /// A page of live responses that pass `filter`, first sent first. Uses
    /// the same ordering and offset rules as [`FormStore::page`].
    pub fn page_filtered(
        &self,
        offset: usize,
        limit: usize,
        filter: &ResponseFilter,
    ) -> Result<Vec<StoredResponse>> {
        let (clause, mut binds) = filter_clause(filter);
        let limit_at = bind(&mut binds, SqlValue::Integer(limit as i64));
        let offset_at = bind(&mut binds, SqlValue::Integer(offset as i64));
        let sql = format!(
            "SELECT r.id, r.edit_hash, r.sent_at, r.changed_at, r.payment_id FROM responses r
             WHERE {clause}
             ORDER BY r.sent_at, r.id
             LIMIT {limit_at} OFFSET {offset_at}"
        );
        let mut stmt = self
            .conn
            .prepare(&sql)
            .context("prepare filtered form answer page")?;
        let rows = stmt
            .query_map(params_from_iter(binds.iter()), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            })
            .context("read filtered form answer page")?;
        let mut out = Vec::new();
        for row in rows {
            let (id, edit_hash, sent_at, changed_at, payment_id) = row?;
            out.push(StoredResponse {
                answers: self.answers_for(&id)?,
                id,
                edit_hash,
                sent_at,
                changed_at,
                payment_id,
            });
        }
        Ok(out)
    }

    /// How many live responses pass `filter`. Pairs with
    /// [`FormStore::page_filtered`] for the total under a search.
    pub fn count_filtered(&self, filter: &ResponseFilter) -> Result<u64> {
        let (clause, binds) = filter_clause(filter);
        let sql = format!("SELECT COUNT(*) FROM responses r WHERE {clause}");
        let n: i64 = self
            .conn
            .query_row(&sql, params_from_iter(binds.iter()), |row| row.get(0))
            .context("count filtered form answers")?;
        Ok(n as u64)
    }

    fn answers_for(&self, response_id: &str) -> Result<Map<String, Value>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT question_id, value FROM answers
                 WHERE response_id = ?1 ORDER BY question_id",
            )
            .context("prepare form answers")?;
        let rows = stmt
            .query_map(params![response_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .context("read form answers")?;
        let mut out = Map::new();
        for row in rows {
            let (question_id, text) = row?;
            let value = serde_json::from_str(&text).unwrap_or(Value::String(text));
            out.insert(question_id, value);
        }
        Ok(out)
    }

    /// Per-question counts for the Responses tab. Only questions whose type
    /// needs value counts (choice and number) are asked for values; a free
    /// text question can have tens of thousands of distinct answers and must
    /// not be grouped just to be thrown away.
    pub fn summary(
        &self,
        include_values: &std::collections::HashSet<String>,
    ) -> Result<Vec<QuestionSummary>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT a.question_id, COUNT(DISTINCT a.response_id)
                 FROM answers a
                 JOIN responses r ON r.id = a.response_id
                 WHERE r.deleted = 0
                 GROUP BY a.question_id
                 ORDER BY a.question_id",
            )
            .context("prepare form summary")?;
        let answered: Vec<(String, u64)> = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u64))
            })
            .context("read form summary")?
            .collect::<std::result::Result<_, _>>()?;

        let mut by_question: std::collections::HashMap<String, Vec<SummaryValue>> =
            std::collections::HashMap::new();
        if !include_values.is_empty() {
            let placeholders = (1..=include_values.len())
                .map(|i| format!("?{i}"))
                .collect::<Vec<_>>()
                .join(",");
            let sql = format!(
                "SELECT a.question_id, a.value, COUNT(*)
                 FROM answers a
                 JOIN responses r ON r.id = a.response_id
                 WHERE r.deleted = 0 AND a.question_id IN ({placeholders})
                 GROUP BY a.question_id, a.value
                 ORDER BY a.question_id, COUNT(*) DESC, a.value"
            );
            let mut values_stmt = self
                .conn
                .prepare(&sql)
                .context("prepare form summary values")?;
            let rows = values_stmt
                .query_map(params_from_iter(include_values.iter()), |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)? as u64,
                    ))
                })
                .context("read form summary values")?;
            for row in rows {
                let (question_id, text, count) = row?;
                let value = serde_json::from_str(&text).unwrap_or(Value::String(text));
                by_question
                    .entry(question_id)
                    .or_default()
                    .push(SummaryValue { value, count });
            }
        }
        Ok(answered
            .into_iter()
            .map(|(question_id, answered)| QuestionSummary {
                values: by_question.remove(&question_id).unwrap_or_default(),
                question_id,
                answered,
            })
            .collect())
    }

    /// Stream every live answer to one question to `each`, parsed from its
    /// stored JSON. Nothing is collected, so a caller can fold thousands of
    /// answers (a ranking or a grid) into a small total.
    pub fn for_each_answer(&self, question_id: &str, mut each: impl FnMut(Value)) -> Result<()> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT a.value FROM answers a
                 JOIN responses r ON r.id = a.response_id
                 WHERE r.deleted = 0 AND a.question_id = ?1",
            )
            .context("prepare form answer stream")?;
        let rows = stmt
            .query_map(params![question_id], |row| row.get::<_, String>(0))
            .context("read form answer stream")?;
        for row in rows {
            let text = row?;
            each(serde_json::from_str(&text).unwrap_or(Value::String(text)));
        }
        Ok(())
    }

    /// Append a brand-new response. The caller holds the per-form lock and
    /// has already checked the form's response cap.
    pub fn insert(
        &mut self,
        id: &str,
        edit_hash: &str,
        at: i64,
        answers: &Map<String, Value>,
    ) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        insert_new_response(&tx, id, edit_hash, at, answers, None)?;
        tx.commit().context("commit form response")?;
        Ok(())
    }

    /// Append a brand-new response and fill each auto-numbered question with
    /// the next value from its counter. The counters and the response are
    /// written in one transaction, so two submissions never share a number.
    /// Returns the answers as stored, including the generated numbers.
    pub fn insert_with_numbers(
        &mut self,
        id: &str,
        edit_hash: &str,
        at: i64,
        answers: &Map<String, Value>,
        number_questions: &[String],
    ) -> Result<Map<String, Value>> {
        let tx = self.conn.unchecked_transaction()?;
        let stored = numbered_answers(&tx, answers, number_questions)?;
        insert_new_response(&tx, id, edit_hash, at, &stored, None)?;
        tx.commit().context("commit form response")?;
        Ok(stored)
    }

    /// Append a response for a paid submission, keyed by its Stripe payment
    /// id. If a response already holds that payment, nothing is written and
    /// its id comes back as [`InsertPaid::AlreadySaved`], so a retried
    /// webhook or a reload cannot save a second response. Numbers advance
    /// only when the response is written.
    ///
    /// The check and the insert share one transaction. The unique index is
    /// the final guard: if a racing writer gets in first, the rejected insert
    /// rolls back and the winner's id is read back.
    pub fn insert_paid(
        &mut self,
        id: &str,
        edit_hash: &str,
        at: i64,
        answers: &Map<String, Value>,
        number_questions: &[String],
        payment_id: &str,
    ) -> Result<InsertPaid> {
        let tx = self.conn.unchecked_transaction()?;
        if let Some(existing) = response_for_payment(&tx, payment_id)? {
            return Ok(InsertPaid::AlreadySaved(existing));
        }
        let stored = numbered_answers(&tx, answers, number_questions)?;
        let written = insert_new_response(&tx, id, edit_hash, at, &stored, Some(payment_id))
            .and_then(|()| tx.commit().context("commit form response"));
        match written {
            Ok(()) => Ok(InsertPaid::Inserted),
            Err(e) if is_unique_violation(&e) => {
                match response_for_payment(&self.conn, payment_id)? {
                    Some(existing) => Ok(InsertPaid::AlreadySaved(existing)),
                    None => Err(e),
                }
            }
            Err(e) => Err(e),
        }
    }

    /// Replace an existing response's answers and change time.
    pub fn update(&mut self, id: &str, at: i64, answers: &Map<String, Value>) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        let changed = tx
            .execute(
                "UPDATE responses SET changed_at = ?2, deleted = 0
                 WHERE id = ?1",
                params![id, at],
            )
            .context("update form response")?;
        if changed == 0 {
            tx.commit()?;
            return Err(anyhow!("form response is gone"));
        }
        tx.execute("DELETE FROM answers WHERE response_id = ?1", params![id])
            .context("replace form answers")?;
        insert_answers(&tx, id, answers)?;
        bump(&tx)?;
        tx.commit().context("commit form response change")?;
        Ok(())
    }

    /// Remove one response and its answers. Returns false when it was
    /// already gone, so the caller can keep the existing 404.
    ///
    /// The row is removed, not soft-deleted, so its `payment_id` is free
    /// again and a later paid submission with that payment would insert a
    /// second response. Refunds are handled in Stripe, not here.
    pub fn delete(&mut self, id: &str) -> Result<bool> {
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("DELETE FROM answers WHERE response_id = ?1", params![id])
            .context("delete form answers")?;
        let removed = tx
            .execute("DELETE FROM responses WHERE id = ?1", params![id])
            .context("delete form response")?;
        if removed > 0 {
            bump(&tx)?;
        }
        tx.commit().context("commit form answer delete")?;
        Ok(removed > 0)
    }

    /// Remove many responses and their answers in one transaction with a
    /// single revision bump. Ids that are not in the store are skipped, and
    /// repeated ids are removed once. Returns the ids actually removed, in
    /// the order they were given. More than `MAX_DELETE_MANY` ids is an
    /// error, and nothing is removed.
    pub fn delete_many(&mut self, ids: &[String]) -> Result<Vec<String>> {
        if ids.len() > MAX_DELETE_MANY {
            return Err(anyhow!(
                "delete at most {MAX_DELETE_MANY} responses at a time"
            ));
        }
        let tx = self.conn.unchecked_transaction()?;
        let mut seen = std::collections::HashSet::new();
        let mut removed = Vec::with_capacity(ids.len());
        for id in ids {
            if !seen.insert(id.as_str()) {
                continue;
            }
            tx.execute("DELETE FROM answers WHERE response_id = ?1", params![id])
                .context("delete form answers")?;
            let gone = tx
                .execute("DELETE FROM responses WHERE id = ?1", params![id])
                .context("delete form response")?;
            if gone > 0 {
                removed.push(id.clone());
            }
        }
        if !removed.is_empty() {
            bump(&tx)?;
        }
        tx.commit().context("commit form response delete")?;
        Ok(removed)
    }

    /// Remove every response sent before `cutoff_unix` and its answers,
    /// soft-deleted rows included, in one transaction with a single revision
    /// bump. Returns the removed records so the caller can delete their
    /// attachments. Auto-number counters are kept, so later responses never
    /// reuse a number. Paid responses are never purged: their `payment_id` is
    /// the only guard against replaying a Stripe payment. Does nothing and leaves the revision alone when no
    /// response is old enough.
    pub fn purge_older_than(&mut self, cutoff_unix: i64) -> Result<Vec<StoredResponse>> {
        let tx = self.conn.unchecked_transaction()?;
        let heads: Vec<(String, String, i64, i64, Option<String>)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT id, edit_hash, sent_at, changed_at, payment_id FROM responses
                     WHERE sent_at < ?1 AND payment_id IS NULL
                     ORDER BY sent_at, id",
                )
                .context("prepare form purge")?;
            let rows = stmt
                .query_map(params![cutoff_unix], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))
                })
                .context("read form purge candidates")?;
            rows.collect::<rusqlite::Result<_>>()
                .context("read form purge candidates")?
        };
        if heads.is_empty() {
            return Ok(Vec::new());
        }
        let mut removed = Vec::with_capacity(heads.len());
        for (id, edit_hash, sent_at, changed_at, payment_id) in heads {
            let answers = self.answers_for(&id)?;
            tx.execute("DELETE FROM answers WHERE response_id = ?1", params![id])
                .context("purge form answers")?;
            tx.execute("DELETE FROM responses WHERE id = ?1", params![id])
                .context("purge form response")?;
            removed.push(StoredResponse {
                id,
                edit_hash,
                sent_at,
                changed_at,
                payment_id,
                answers,
            });
        }
        bump(&tx)?;
        tx.commit().context("commit form purge")?;
        Ok(removed)
    }

    /// Remove every answer. Used by the owner-facing clear action after a
    /// confirmation; the revision still moves so an open editor conflicts.
    pub fn clear(&mut self) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("DELETE FROM answers", [])
            .context("clear form answers")?;
        tx.execute("DELETE FROM responses", [])
            .context("clear form responses")?;
        bump(&tx)?;
        tx.commit().context("commit form clear")?;
        // Reclaim the pages the deleted rows occupied. Incremental mode is
        // used when the database was created with it; otherwise a full
        // VACUUM is the only way to shrink the file. Clear is rare.
        let mode: i64 = self
            .conn
            .pragma_query_value(None, "auto_vacuum", |row| row.get(0))
            .unwrap_or(0);
        if mode == 2 {
            let _ = self.conn.execute_batch("PRAGMA incremental_vacuum");
        } else {
            let _ = self.conn.execute_batch("VACUUM");
        }
        Ok(())
    }

    /// Write every live response as JSONL, for a backup or an export. The
    /// writer is not buffered here so the caller can stream it.
    pub fn export_jsonl(&self, mut out: impl Write) -> Result<()> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, sent_at, changed_at, payment_id FROM responses
                 WHERE deleted = 0 ORDER BY sent_at, id",
            )
            .context("prepare form export")?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            })
            .context("read form export")?;
        for row in rows {
            let (id, sent_at, changed_at, payment_id) = row?;
            let rec = StoredResponse {
                answers: self.answers_for(&id)?,
                id,
                edit_hash: String::new(),
                sent_at,
                changed_at,
                payment_id,
            };
            serde_json::to_writer(&mut out, &response_json(&rec))?;
            out.write_all(b"\n")?;
        }
        Ok(())
    }
}

/// The WHERE condition (without the keyword) for a filter, with the values
/// it binds. Every user-supplied value goes through a `?N` placeholder.
fn filter_clause(filter: &ResponseFilter) -> (String, Vec<SqlValue>) {
    let mut binds: Vec<SqlValue> = Vec::new();
    let mut clauses = vec!["r.deleted = 0".to_string()];

    let text = filter
        .text
        .as_deref()
        .map(capped_text)
        .filter(|t| !t.trim().is_empty());
    if let Some(text) = text {
        let pattern = bind(
            &mut binds,
            SqlValue::Text(like_contains(&json_fragment(&text))),
        );
        clauses.push(format!(
            "EXISTS (SELECT 1 FROM answers a
                     WHERE a.response_id = r.id AND a.value LIKE {pattern} ESCAPE '\\')"
        ));
    }

    for (question_id, op, text) in filter.column.iter().take(MAX_COLUMN_FILTERS) {
        let question = bind(&mut binds, SqlValue::Text(question_id.clone()));
        let test = match op {
            FilterOp::Equals => {
                let value = bind(&mut binds, SqlValue::Text(json_encoded(text)));
                format!("a.value = {value}")
            }
            FilterOp::Contains => {
                let pattern = bind(
                    &mut binds,
                    SqlValue::Text(like_contains(&json_fragment(text))),
                );
                format!("a.value LIKE {pattern} ESCAPE '\\'")
            }
        };
        clauses.push(format!(
            "EXISTS (SELECT 1 FROM answers a
                     WHERE a.response_id = r.id AND a.question_id = {question} AND {test})"
        ));
    }

    if let Some(from) = filter.from {
        let at = bind(&mut binds, SqlValue::Integer(from));
        clauses.push(format!("r.sent_at >= {at}"));
    }
    if let Some(to) = filter.to {
        let at = bind(&mut binds, SqlValue::Integer(to));
        clauses.push(format!("r.sent_at <= {at}"));
    }
    (clauses.join(" AND "), binds)
}

/// Push a bound value and return its `?N` placeholder.
fn bind(binds: &mut Vec<SqlValue>, value: SqlValue) -> String {
    binds.push(value);
    format!("?{}", binds.len())
}

/// The search text cut to [`MAX_SEARCH_CHARS`] characters.
fn capped_text(text: &str) -> String {
    text.chars().take(MAX_SEARCH_CHARS).collect()
}

/// The answer's JSON encoding as one string, quotes included. Answers are
/// stored as JSON text, so this is what an exact match compares against.
fn json_encoded(text: &str) -> String {
    serde_json::to_string(&Value::String(text.to_owned())).unwrap_or_default()
}

/// The JSON encoding without its surrounding quotes, so a substring search
/// finds text the way it is stored (for example `"` as `\"`).
fn json_fragment(text: &str) -> String {
    let encoded = json_encoded(text);
    encoded
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or_default()
        .to_owned()
}

/// A LIKE pattern that matches `fragment` anywhere. `%`, `_` and the escape
/// character `\` in the fragment are escaped so they match literally.
fn like_contains(fragment: &str) -> String {
    let mut out = String::from("%");
    for ch in fragment.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('%');
    out
}

fn bump(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    tx.execute(
        "UPDATE form_meta SET revision = revision + 1 WHERE id = 1",
        [],
    )
    .context("bump form answers revision")?;
    Ok(())
}

/// The response row, its answers and the revision bump, inside the caller's
/// transaction. `payment_id` is set only for a paid submission.
fn insert_new_response(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    edit_hash: &str,
    at: i64,
    answers: &Map<String, Value>,
    payment_id: Option<&str>,
) -> Result<()> {
    tx.execute(
        "INSERT INTO responses (id, edit_hash, sent_at, changed_at, deleted, payment_id)
         VALUES (?1, ?2, ?3, ?3, 0, ?4)",
        params![id, edit_hash, at, payment_id],
    )
    .context("insert form response")?;
    insert_answers(tx, id, answers)?;
    bump(tx)
}

/// The answers with each auto-numbered question filled from its counter.
/// Runs inside the caller's transaction, so a rolled-back insert also gives
/// its numbers back.
fn numbered_answers(
    tx: &rusqlite::Transaction<'_>,
    answers: &Map<String, Value>,
    number_questions: &[String],
) -> Result<Map<String, Value>> {
    let mut stored = answers.clone();
    let mut seen = std::collections::HashSet::new();
    for question_id in number_questions {
        if !seen.insert(question_id.as_str()) {
            continue;
        }
        let last: i64 = tx
            .query_row(
                "INSERT INTO counters (question_id, last) VALUES (?1, 1)
                 ON CONFLICT (question_id) DO UPDATE SET last = last + 1
                 RETURNING last",
                params![question_id],
                |row| row.get(0),
            )
            .context("advance form question number")?;
        stored.insert(question_id.clone(), Value::from(last));
    }
    Ok(stored)
}

/// The response id that holds `payment_id`, live or soft-deleted.
fn response_for_payment(conn: &Connection, payment_id: &str) -> Result<Option<String>> {
    conn.query_row(
        "SELECT id FROM responses WHERE payment_id = ?1 LIMIT 1",
        params![payment_id],
        |row| row.get(0),
    )
    .optional()
    .context("find form answer for payment")
}

/// True when the error is a uniqueness violation from SQLite. The caller
/// re-reads the payment to tell a lost race apart from a duplicate id.
fn is_unique_violation(err: &anyhow::Error) -> bool {
    matches!(
        err.downcast_ref::<rusqlite::Error>(),
        Some(rusqlite::Error::SqliteFailure(failure, _))
            if failure.code == rusqlite::ErrorCode::ConstraintViolation
    )
}

fn insert_answers(
    tx: &rusqlite::Transaction<'_>,
    response_id: &str,
    answers: &Map<String, Value>,
) -> Result<()> {
    let mut stmt = tx
        .prepare(
            "INSERT INTO answers (response_id, question_id, value)
             VALUES (?1, ?2, ?3)",
        )
        .context("prepare form answer insert")?;
    for (question_id, value) in answers {
        let text = serde_json::to_string(value)?;
        stmt.execute(params![response_id, question_id, text])
            .context("insert form answer")?;
    }
    Ok(())
}

fn init_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS responses (
            id TEXT PRIMARY KEY,
            edit_hash TEXT NOT NULL,
            sent_at INTEGER NOT NULL,
            changed_at INTEGER NOT NULL,
            deleted INTEGER NOT NULL DEFAULT 0,
            payment_id TEXT
        );
        CREATE INDEX IF NOT EXISTS responses_edit ON responses(edit_hash);
        CREATE INDEX IF NOT EXISTS responses_live ON responses(deleted, sent_at, id);
        CREATE UNIQUE INDEX IF NOT EXISTS responses_payment ON responses(payment_id)
            WHERE payment_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS answers (
            response_id TEXT NOT NULL REFERENCES responses(id) ON DELETE CASCADE,
            question_id TEXT NOT NULL,
            value TEXT NOT NULL,
            PRIMARY KEY (response_id, question_id)
        );
        CREATE INDEX IF NOT EXISTS answers_question ON answers(question_id, value);
        CREATE TABLE IF NOT EXISTS counters (
            question_id TEXT PRIMARY KEY,
            last INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS form_meta (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            revision INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO form_meta (id, revision) VALUES (1, 0);",
    )
    .context("initialize form answers database")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn form_path(dir: &Path, name: &str) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, b"{}").unwrap();
        path
    }

    fn answers(pairs: &[(&str, Value)]) -> Map<String, Value> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect()
    }

    #[test]
    fn sidecar_name_is_hidden_and_keeps_the_form_stem() {
        let dir = tempfile::tempdir().unwrap();
        let form = form_path(dir.path(), "Rsvp.lunaform");
        let db = db_path_for(&form).unwrap();
        assert_eq!(
            db.file_name().unwrap().to_str().unwrap(),
            ".Rsvp.lunaform.responses.sqlite"
        );
        let private = dir
            .path()
            .join(".luna-123e4567-e89b-12d3-a456-426614174000-rsvp");
        assert_eq!(
            db_path_for(&private)
                .unwrap()
                .file_name()
                .unwrap()
                .to_str()
                .unwrap(),
            ".luna-123e4567-e89b-12d3-a456-426614174000-rsvp.responses.sqlite"
        );
    }

    #[test]
    fn insert_edit_delete_and_summary_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let form = form_path(dir.path(), "rsvp.lunaform");
        let db = db_path_for(&form).unwrap();
        let mut store = FormStore::open(&db).unwrap();
        assert_eq!(store.live_count().unwrap(), 0);
        assert_eq!(store.revision().unwrap(), 0);

        store
            .insert("r1", "hash-1", 10, &answers(&[("q1", json!("yes"))]))
            .unwrap();
        store
            .insert("r2", "hash-2", 20, &answers(&[("q1", json!("no"))]))
            .unwrap();
        assert_eq!(store.live_count().unwrap(), 2);
        assert_eq!(store.revision().unwrap(), 2);
        assert_eq!(
            store.find_by_edit_hash("hash-2").unwrap().as_deref(),
            Some("r2")
        );

        let page = store.page(0, 1).unwrap();
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].id, "r1");
        assert_eq!(page[0].answers["q1"], json!("yes"));

        let summary = store
            .summary(&std::collections::HashSet::from(["q1".to_string()]))
            .unwrap();
        assert_eq!(summary.len(), 1);
        assert_eq!(summary[0].answered, 2);
        assert_eq!(summary[0].values.len(), 2);

        store
            .update("r1", 30, &answers(&[("q1", json!("maybe"))]))
            .unwrap();
        let r1 = store.get("r1").unwrap().unwrap();
        assert_eq!(r1.answers["q1"], json!("maybe"));
        assert_eq!(r1.sent_at, 10);
        assert_eq!(r1.changed_at, 30);

        assert!(store.delete("r2").unwrap());
        assert!(!store.delete("r2").unwrap());
        assert_eq!(store.live_count().unwrap(), 1);

        let before = store.revision().unwrap();
        store.clear().unwrap();
        assert_eq!(store.live_count().unwrap(), 0);
        assert!(
            store.revision().unwrap() > before,
            "a clear moves the revision"
        );
    }

    #[test]
    fn reopen_keeps_data_and_revision() {
        let dir = tempfile::tempdir().unwrap();
        let form = form_path(dir.path(), "rsvp.lunaform");
        let db = db_path_for(&form).unwrap();
        {
            let mut store = FormStore::open(&db).unwrap();
            store
                .insert("r1", "hash", 1, &answers(&[("q1", json!("yes"))]))
                .unwrap();
        }
        let store = FormStore::open(&db).unwrap();
        assert_eq!(store.live_count().unwrap(), 1);
        assert_eq!(store.revision().unwrap(), 1);
        assert_eq!(
            store.get("r1").unwrap().unwrap().answers["q1"],
            json!("yes")
        );
    }

    #[test]
    fn snapshot_is_a_complete_database() {
        let dir = tempfile::tempdir().unwrap();
        let form = form_path(dir.path(), "rsvp.lunaform");
        let db = db_path_for(&form).unwrap();
        let mut store = FormStore::open(&db).unwrap();
        store
            .insert("r1", "hash", 1, &answers(&[("q1", json!("yes"))]))
            .unwrap();
        drop(store);
        let copy = dir.path().join("copy.sqlite");
        snapshot_db(&db, &copy).unwrap();
        let store = FormStore::open(&copy).unwrap();
        assert_eq!(store.live_count().unwrap(), 1);
    }

    #[test]
    fn read_open_refuses_a_newer_schema() {
        let dir = tempfile::tempdir().unwrap();
        let form = form_path(dir.path(), "rsvp.lunaform");
        let db = db_path_for(&form).unwrap();
        drop(FormStore::open(&db).unwrap());
        let conn = Connection::open(&db).unwrap();
        conn.pragma_update(None, "user_version", SCHEMA_VERSION + 1)
            .unwrap();
        drop(conn);
        assert!(FormStore::open_read(&db).is_err());
    }

    #[test]
    fn export_is_latest_live_records_only() {
        let dir = tempfile::tempdir().unwrap();
        let form = form_path(dir.path(), "rsvp.lunaform");
        let db = db_path_for(&form).unwrap();
        let mut store = FormStore::open(&db).unwrap();
        store
            .insert("r1", "hash", 1, &answers(&[("q1", json!("yes"))]))
            .unwrap();
        store
            .update("r1", 2, &answers(&[("q1", json!("no"))]))
            .unwrap();
        let mut out = Vec::new();
        store.export_jsonl(&mut out).unwrap();
        let text = String::from_utf8(out).unwrap();
        assert_eq!(text.lines().count(), 1);
        assert!(text.contains("\"no\""));
    }

    fn number_store() -> (tempfile::TempDir, FormStore) {
        let dir = tempfile::tempdir().unwrap();
        let form = form_path(dir.path(), "rsvp.lunaform");
        let db = db_path_for(&form).unwrap();
        let store = FormStore::open(&db).unwrap();
        (dir, store)
    }

    #[test]
    fn numbers_count_up_in_order_and_keep_other_answers() {
        let (_dir, mut store) = number_store();
        let q = vec!["num".to_string()];
        for (i, id) in ["r1", "r2", "r3"].iter().enumerate() {
            let n = i as i64 + 1;
            let stored = store
                .insert_with_numbers(id, "hash", n, &answers(&[("name", json!("Ada"))]), &q)
                .unwrap();
            assert_eq!(stored["num"], json!(n));
            assert_eq!(stored["name"], json!("Ada"));
            let saved = store.get(id).unwrap().unwrap();
            assert_eq!(saved.answers["num"], json!(n));
        }
    }

    #[test]
    fn numbers_continue_after_deletes_and_never_repeat() {
        let (_dir, mut store) = number_store();
        let q = vec!["num".to_string()];
        let first = store
            .insert_with_numbers("r1", "h1", 1, &answers(&[]), &q)
            .unwrap();
        let second = store
            .insert_with_numbers("r2", "h2", 2, &answers(&[]), &q)
            .unwrap();
        assert_eq!(first["num"], json!(1));
        assert_eq!(second["num"], json!(2));

        assert!(store.delete("r1").unwrap());
        assert!(store.delete("r2").unwrap());
        assert_eq!(store.live_count().unwrap(), 0);

        let third = store
            .insert_with_numbers("r3", "h3", 3, &answers(&[]), &q)
            .unwrap();
        assert_eq!(third["num"], json!(3));
        assert!(store.delete("r3").unwrap());

        let fourth = store
            .insert_with_numbers("r4", "h4", 4, &answers(&[]), &q)
            .unwrap();
        assert_eq!(fourth["num"], json!(4));
    }

    #[test]
    fn clear_keeps_counting() {
        let (_dir, mut store) = number_store();
        let q = vec!["num".to_string()];
        store
            .insert_with_numbers("r1", "h1", 1, &answers(&[]), &q)
            .unwrap();
        store
            .insert_with_numbers("r2", "h2", 2, &answers(&[]), &q)
            .unwrap();
        store.clear().unwrap();
        assert_eq!(store.live_count().unwrap(), 0);

        let after = store
            .insert_with_numbers("r3", "h3", 3, &answers(&[]), &q)
            .unwrap();
        assert_eq!(after["num"], json!(3));
        assert_eq!(store.live_count().unwrap(), 1);
    }

    fn answer_rows(store: &FormStore, id: &str) -> i64 {
        store
            .conn
            .query_row(
                "SELECT COUNT(*) FROM answers WHERE response_id = ?1",
                params![id],
                |row| row.get(0),
            )
            .unwrap()
    }

    fn purged_ids(rows: Vec<StoredResponse>) -> Vec<String> {
        rows.into_iter().map(|r| r.id).collect()
    }

    #[test]
    fn purge_removes_only_older_rows_and_returns_their_ids() {
        let (_dir, mut store) = number_store();
        let q = vec!["num".to_string()];
        store
            .insert_with_numbers("r1", "h1", 10, &answers(&[("name", json!("Ada"))]), &q)
            .unwrap();
        store
            .insert_with_numbers("r2", "h2", 20, &answers(&[("name", json!("Bo"))]), &q)
            .unwrap();
        store
            .insert_with_numbers("r3", "h3", 30, &answers(&[("name", json!("Cy"))]), &q)
            .unwrap();

        // The cutoff is strict: a response sent exactly at it stays.
        let purged = purged_ids(store.purge_older_than(20).unwrap());
        assert_eq!(purged, vec!["r1".to_string()]);
        assert!(store.get("r1").unwrap().is_none());
        assert_eq!(answer_rows(&store, "r1"), 0);
        assert!(store.get("r2").unwrap().is_some());
        assert!(store.get("r3").unwrap().is_some());
        assert_eq!(store.live_count().unwrap(), 2);

        let purged = purged_ids(store.purge_older_than(25).unwrap());
        assert_eq!(purged, vec!["r2".to_string()]);
        assert_eq!(answer_rows(&store, "r2"), 0);
        assert_eq!(answer_rows(&store, "r3"), 2);
        assert_eq!(store.live_count().unwrap(), 1);
    }

    #[test]
    fn purge_is_idempotent_and_keeps_revision_when_nothing_matches() {
        let (_dir, mut store) = number_store();
        let q = vec!["num".to_string()];
        store
            .insert_with_numbers("r1", "h1", 10, &answers(&[]), &q)
            .unwrap();
        store
            .insert_with_numbers("r2", "h2", 50, &answers(&[]), &q)
            .unwrap();

        let before = store.revision().unwrap();
        assert!(store.purge_older_than(5).unwrap().is_empty());
        assert_eq!(store.revision().unwrap(), before);
        assert_eq!(store.live_count().unwrap(), 2);

        assert_eq!(
            purged_ids(store.purge_older_than(20).unwrap()),
            vec!["r1".to_string()]
        );
        let after = store.revision().unwrap();
        assert_eq!(after, before + 1, "one bump for the whole purge");

        assert!(store.purge_older_than(20).unwrap().is_empty());
        assert_eq!(store.revision().unwrap(), after);
        assert_eq!(store.live_count().unwrap(), 1);
    }

    #[test]
    fn purge_bumps_revision_once_for_many_rows() {
        let (_dir, mut store) = number_store();
        let q = vec!["num".to_string()];
        for (i, id) in ["r1", "r2", "r3"].iter().enumerate() {
            store
                .insert_with_numbers(id, "h", i as i64, &answers(&[("a", json!(1))]), &q)
                .unwrap();
        }
        let before = store.revision().unwrap();
        let purged = store.purge_older_than(100).unwrap();
        assert_eq!(purged.len(), 3);
        assert_eq!(store.revision().unwrap(), before + 1);
        assert_eq!(store.live_count().unwrap(), 0);
    }

    #[test]
    fn delete_many_skips_unknown_ids_and_bumps_revision_once() {
        let (_dir, mut store) = number_store();
        let q = vec!["num".to_string()];
        for id in ["r1", "r2", "r3"] {
            store
                .insert_with_numbers(id, "h", 1, &answers(&[("a", json!(1))]), &q)
                .unwrap();
        }
        let before = store.revision().unwrap();

        let ids: Vec<String> = ["r1", "nope", "r3", "r1"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let removed = store.delete_many(&ids).unwrap();
        assert_eq!(removed, vec!["r1".to_string(), "r3".to_string()]);
        assert_eq!(store.revision().unwrap(), before + 1, "one bump for the set");
        assert!(store.get("r1").unwrap().is_none());
        assert!(store.get("r3").unwrap().is_none());
        assert!(store.get("r2").unwrap().is_some());
        assert_eq!(answer_rows(&store, "r1"), 0, "answers go with the response");
        assert_eq!(answer_rows(&store, "r3"), 0);
        assert_eq!(answer_rows(&store, "r2"), 2);
        assert_eq!(store.live_count().unwrap(), 1);

        // Nothing left to remove: no removal, no revision move.
        let after = store.revision().unwrap();
        assert!(store.delete_many(&ids).unwrap().is_empty());
        assert!(store.delete_many(&[]).unwrap().is_empty());
        assert_eq!(store.revision().unwrap(), after);
    }

    #[test]
    fn delete_many_refuses_more_than_the_cap_and_removes_nothing() {
        let (_dir, mut store) = number_store();
        store
            .insert_with_numbers("r1", "h", 1, &answers(&[]), &[])
            .unwrap();
        let before = store.revision().unwrap();
        let too_many: Vec<String> = (0..=MAX_DELETE_MANY)
            .map(|i| format!("id{i}"))
            .chain(std::iter::once("r1".to_string()))
            .collect();
        assert!(store.delete_many(&too_many).is_err());
        assert!(store.get("r1").unwrap().is_some());
        assert_eq!(store.revision().unwrap(), before);

        let at_cap: Vec<String> = (0..MAX_DELETE_MANY).map(|i| format!("id{i}")).collect();
        assert!(store.delete_many(&at_cap).unwrap().is_empty());
    }

    #[test]
    fn purge_returns_answers_and_takes_soft_deleted_rows() {
        let (_dir, mut store) = number_store();
        let q = vec!["num".to_string()];
        store
            .insert_with_numbers("r1", "h1", 10, &answers(&[("name", json!("Ada"))]), &q)
            .unwrap();
        store
            .conn
            .execute("UPDATE responses SET deleted = 1 WHERE id = 'r1'", [])
            .unwrap();
        let purged = store.purge_older_than(20).unwrap();
        assert_eq!(purged.len(), 1);
        assert_eq!(purged[0].answers.get("name"), Some(&json!("Ada")));
        assert_eq!(answer_rows(&store, "r1"), 0);
        let left: i64 = store
            .conn
            .query_row("SELECT COUNT(*) FROM responses", [], |row| row.get(0))
            .unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn purge_keeps_paid_responses_so_a_payment_cannot_be_replayed() {
        let (_dir, mut store) = number_store();
        store
            .insert_paid("r1", "h1", 1, &answers(&[("name", json!("Ada"))]), &[], "pi_1")
            .unwrap();
        store
            .insert_with_numbers("r2", "h2", 2, &answers(&[]), &["num".to_string()])
            .unwrap();
        assert_eq!(purged_ids(store.purge_older_than(100).unwrap()), vec!["r2".to_string()]);
        assert!(store.get("r1").unwrap().is_some());
        let again = store
            .insert_paid("r3", "h3", 200, &answers(&[]), &[], "pi_1")
            .unwrap();
        assert_eq!(again, InsertPaid::AlreadySaved("r1".to_string()));
    }

    #[test]
    fn purge_keeps_auto_number_counters() {
        let (_dir, mut store) = number_store();
        let q = vec!["num".to_string()];
        store
            .insert_with_numbers("r1", "h1", 1, &answers(&[]), &q)
            .unwrap();
        store
            .insert_with_numbers("r2", "h2", 2, &answers(&[]), &q)
            .unwrap();
        assert_eq!(store.purge_older_than(10).unwrap().len(), 2);
        assert_eq!(store.live_count().unwrap(), 0);

        let next = store
            .insert_with_numbers("r3", "h3", 11, &answers(&[]), &q)
            .unwrap();
        assert_eq!(next["num"], json!(3));
    }

    #[test]
    fn two_questions_count_independently() {
        let (_dir, mut store) = number_store();
        let both = vec!["a".to_string(), "b".to_string()];
        let only_a = vec!["a".to_string()];
        let only_b = vec!["b".to_string()];

        let r1 = store
            .insert_with_numbers("r1", "h1", 1, &answers(&[]), &both)
            .unwrap();
        assert_eq!(r1["a"], json!(1));
        assert_eq!(r1["b"], json!(1));

        let r2 = store
            .insert_with_numbers("r2", "h2", 2, &answers(&[]), &only_a)
            .unwrap();
        assert_eq!(r2["a"], json!(2));
        assert!(!r2.contains_key("b"));

        let r3 = store
            .insert_with_numbers("r3", "h3", 3, &answers(&[]), &only_b)
            .unwrap();
        assert_eq!(r3["b"], json!(2));
        assert!(!r3.contains_key("a"));
    }

    fn text_filter(text: &str) -> ResponseFilter {
        ResponseFilter {
            text: Some(text.to_string()),
            ..Default::default()
        }
    }

    fn column_filter(question: &str, op: FilterOp, text: &str) -> ResponseFilter {
        ResponseFilter {
            column: vec![(question.to_string(), op, text.to_string())],
            ..Default::default()
        }
    }

    fn filtered_ids(rows: Vec<StoredResponse>) -> Vec<String> {
        rows.into_iter().map(|r| r.id).collect()
    }

    #[test]
    fn text_search_matches_any_answer() {
        let (_dir, mut store) = number_store();
        store
            .insert(
                "r1",
                "h1",
                1,
                &answers(&[("name", json!("Ada Lovelace")), ("note", json!("likes tea"))]),
            )
            .unwrap();
        store
            .insert(
                "r2",
                "h2",
                2,
                &answers(&[("name", json!("Bo")), ("note", json!("bring cake"))]),
            )
            .unwrap();

        let hit = text_filter("lovelace");
        assert_eq!(filtered_ids(store.page_filtered(0, 10, &hit).unwrap()), vec!["r1"]);
        assert_eq!(store.count_filtered(&hit).unwrap(), 1);

        // The second answer of r1 counts too, not only the first.
        let tea = text_filter("tea");
        assert_eq!(filtered_ids(store.page_filtered(0, 10, &tea).unwrap()), vec!["r1"]);

        let none = text_filter("zebra");
        assert!(store.page_filtered(0, 10, &none).unwrap().is_empty());
        assert_eq!(store.count_filtered(&none).unwrap(), 0);

        // Blank search text is no filter at all.
        let blank = text_filter("   ");
        assert_eq!(store.count_filtered(&blank).unwrap(), 2);
    }

    #[test]
    fn text_search_ignores_ascii_case() {
        let (_dir, mut store) = number_store();
        store
            .insert("r1", "h1", 1, &answers(&[("name", json!("Ada Lovelace"))]))
            .unwrap();
        assert_eq!(store.count_filtered(&text_filter("ADA")).unwrap(), 1);
        assert_eq!(store.count_filtered(&text_filter("lOvElAcE")).unwrap(), 1);
        // Equals is an exact match, so only the exact case passes.
        assert_eq!(
            store
                .count_filtered(&column_filter("name", FilterOp::Equals, "ada lovelace"))
                .unwrap(),
            0
        );
        assert_eq!(
            store
                .count_filtered(&column_filter("name", FilterOp::Contains, "ADA"))
                .unwrap(),
            1
        );
    }

    #[test]
    fn text_search_treats_wildcards_and_escape_as_plain_text() {
        let (_dir, mut store) = number_store();
        let rows = [
            ("r1", "100% sure"),
            ("r2", "1000 sure"),
            ("r3", "a_b"),
            ("r4", "axb"),
            ("r5", "c:\\dir"),
        ];
        for (i, (id, value)) in rows.iter().enumerate() {
            store
                .insert(id, "h", i as i64, &answers(&[("q", json!(value))]))
                .unwrap();
        }

        assert_eq!(
            filtered_ids(store.page_filtered(0, 10, &text_filter("100%")).unwrap()),
            vec!["r1"]
        );
        assert_eq!(
            filtered_ids(store.page_filtered(0, 10, &text_filter("a_b")).unwrap()),
            vec!["r3"]
        );
        assert_eq!(
            filtered_ids(store.page_filtered(0, 10, &text_filter("\\")).unwrap()),
            vec!["r5"]
        );
        assert_eq!(
            filtered_ids(store.page_filtered(0, 10, &text_filter("%")).unwrap()),
            vec!["r1"]
        );
        assert_eq!(
            filtered_ids(store.page_filtered(0, 10, &text_filter("_")).unwrap()),
            vec!["r3"]
        );
    }

    #[test]
    fn column_filter_needs_a_matching_answer_to_that_question() {
        let (_dir, mut store) = number_store();
        store
            .insert("r1", "h1", 1, &answers(&[("q1", json!("yes")), ("q2", json!("x"))]))
            .unwrap();
        store
            .insert("r2", "h2", 2, &answers(&[("q1", json!("no")), ("q2", json!("x"))]))
            .unwrap();
        store
            .insert("r3", "h3", 3, &answers(&[("q1", json!("yes"))]))
            .unwrap();
        store
            .insert("r4", "h4", 4, &answers(&[("q2", json!("y"))]))
            .unwrap();

        let yes = column_filter("q1", FilterOp::Equals, "yes");
        assert_eq!(
            filtered_ids(store.page_filtered(0, 10, &yes).unwrap()),
            vec!["r1", "r3"]
        );

        // Equals is not a substring match, and it is case sensitive.
        let partial = column_filter("q1", FilterOp::Equals, "ye");
        assert_eq!(store.count_filtered(&partial).unwrap(), 0);
        let capital = column_filter("q1", FilterOp::Equals, "Yes");
        assert_eq!(store.count_filtered(&capital).unwrap(), 0);

        let contains = column_filter("q1", FilterOp::Contains, "Y");
        assert_eq!(
            filtered_ids(store.page_filtered(0, 10, &contains).unwrap()),
            vec!["r1", "r3"]
        );

        // Every column filter must pass, not just one.
        let both = ResponseFilter {
            column: vec![
                ("q1".to_string(), FilterOp::Equals, "yes".to_string()),
                ("q2".to_string(), FilterOp::Equals, "x".to_string()),
            ],
            ..Default::default()
        };
        assert_eq!(
            filtered_ids(store.page_filtered(0, 10, &both).unwrap()),
            vec!["r1"]
        );
    }

    #[test]
    fn date_range_is_inclusive_on_sent_at() {
        let (_dir, mut store) = number_store();
        for (id, at) in [("r1", 10), ("r2", 20), ("r3", 30)] {
            store
                .insert(id, "h", at, &answers(&[("q", json!("a"))]))
                .unwrap();
        }
        let between = ResponseFilter {
            from: Some(20),
            to: Some(30),
            ..Default::default()
        };
        assert_eq!(
            filtered_ids(store.page_filtered(0, 10, &between).unwrap()),
            vec!["r2", "r3"]
        );
        assert_eq!(store.count_filtered(&between).unwrap(), 2);

        let gap = ResponseFilter {
            from: Some(11),
            to: Some(19),
            ..Default::default()
        };
        assert_eq!(store.count_filtered(&gap).unwrap(), 0);

        let until = ResponseFilter {
            to: Some(20),
            ..Default::default()
        };
        assert_eq!(
            filtered_ids(store.page_filtered(0, 10, &until).unwrap()),
            vec!["r1", "r2"]
        );

        let since = ResponseFilter {
            from: Some(25),
            ..Default::default()
        };
        assert_eq!(
            filtered_ids(store.page_filtered(0, 10, &since).unwrap()),
            vec!["r3"]
        );
    }

    #[test]
    fn paging_follows_the_filter_and_skips_deleted_rows() {
        let (_dir, mut store) = number_store();
        for i in 0..7i64 {
            let value = if i % 2 == 0 { "match" } else { "other" };
            store
                .insert(
                    &format!("r{i}"),
                    "h",
                    i,
                    &answers(&[("q", json!(value))]),
                )
                .unwrap();
        }
        let filter = column_filter("q", FilterOp::Equals, "match");
        assert_eq!(store.count_filtered(&filter).unwrap(), 4);
        assert_eq!(
            filtered_ids(store.page_filtered(0, 3, &filter).unwrap()),
            vec!["r0", "r2", "r4"]
        );
        assert_eq!(
            filtered_ids(store.page_filtered(3, 3, &filter).unwrap()),
            vec!["r6"]
        );
        assert!(store.page_filtered(4, 3, &filter).unwrap().is_empty());

        // A deleted match leaves both the page and the count.
        assert!(store.delete("r2").unwrap());
        assert_eq!(store.count_filtered(&filter).unwrap(), 3);
        assert_eq!(
            filtered_ids(store.page_filtered(0, 2, &filter).unwrap()),
            vec!["r0", "r4"]
        );
        assert_eq!(
            filtered_ids(store.page_filtered(2, 2, &filter).unwrap()),
            vec!["r6"]
        );

        // A soft-deleted row is hidden from the filtered page and count too.
        store
            .conn
            .execute("UPDATE responses SET deleted = 1 WHERE id = 'r4'", [])
            .unwrap();
        assert_eq!(store.count_filtered(&filter).unwrap(), 2);
        assert_eq!(
            filtered_ids(store.page_filtered(0, 10, &filter).unwrap()),
            vec!["r0", "r6"]
        );
        let everything = ResponseFilter::default();
        assert_eq!(
            store.count_filtered(&everything).unwrap(),
            store.live_count().unwrap()
        );
    }

    #[test]
    fn paid_insert_twice_with_one_payment_keeps_one_response() {
        let (_dir, mut store) = number_store();
        let first = store
            .insert_paid("r1", "h1", 1, &answers(&[("name", json!("Ada"))]), &[], "pi_1")
            .unwrap();
        assert_eq!(first, InsertPaid::Inserted);

        let second = store
            .insert_paid("r2", "h2", 2, &answers(&[("name", json!("Ada again"))]), &[], "pi_1")
            .unwrap();
        assert_eq!(second, InsertPaid::AlreadySaved("r1".to_string()));

        assert_eq!(store.live_count().unwrap(), 1);
        assert!(store.get("r2").unwrap().is_none());
        let kept = store.get("r1").unwrap().unwrap();
        assert_eq!(kept.answers["name"], json!("Ada"));
        assert_eq!(kept.payment_id.as_deref(), Some("pi_1"));
    }

    #[test]
    fn different_payments_each_insert() {
        let (_dir, mut store) = number_store();
        let a = store
            .insert_paid("r1", "h1", 1, &answers(&[]), &[], "pi_1")
            .unwrap();
        let b = store
            .insert_paid("r2", "h2", 2, &answers(&[]), &[], "pi_2")
            .unwrap();
        assert_eq!(a, InsertPaid::Inserted);
        assert_eq!(b, InsertPaid::Inserted);
        assert_eq!(store.live_count().unwrap(), 2);
        assert_eq!(store.find_by_payment("pi_2").unwrap().as_deref(), Some("r2"));
    }

    #[test]
    fn find_by_payment_returns_the_saved_response_or_none() {
        let (_dir, mut store) = number_store();
        store
            .insert_paid("r1", "h1", 1, &answers(&[]), &[], "pi_1")
            .unwrap();
        // A free response has no payment and is never found by one.
        store.insert("r2", "h2", 2, &answers(&[])).unwrap();
        assert_eq!(store.find_by_payment("pi_1").unwrap().as_deref(), Some("r1"));
        assert_eq!(store.find_by_payment("pi_9").unwrap(), None);
        assert_eq!(store.get("r2").unwrap().unwrap().payment_id, None);
    }

    #[test]
    fn unique_index_rejects_a_second_row_with_the_same_payment() {
        let (_dir, mut store) = number_store();
        store
            .insert_paid("r1", "h1", 1, &answers(&[]), &[], "pi_1")
            .unwrap();
        // The index guards the table itself, not only insert_paid.
        let raw = store.conn.execute(
            "INSERT INTO responses (id, edit_hash, sent_at, changed_at, deleted, payment_id)
             VALUES ('r2', 'h2', 2, 2, 0, 'pi_1')",
            [],
        );
        assert!(raw.is_err());
        // Free responses carry NULL, which the partial index ignores.
        store.insert("r3", "h3", 3, &answers(&[])).unwrap();
        store.insert("r4", "h4", 4, &answers(&[])).unwrap();
        assert_eq!(store.live_count().unwrap(), 3);
    }

    #[test]
    fn paid_insert_does_not_advance_numbers_when_already_saved() {
        let (_dir, mut store) = number_store();
        let q = vec!["num".to_string()];
        let first = store
            .insert_paid("r1", "h1", 1, &answers(&[]), &q, "pi_1")
            .unwrap();
        assert_eq!(first, InsertPaid::Inserted);
        let again = store
            .insert_paid("r2", "h2", 2, &answers(&[]), &q, "pi_1")
            .unwrap();
        assert_eq!(again, InsertPaid::AlreadySaved("r1".to_string()));

        let next = store
            .insert_with_numbers("r3", "h3", 3, &answers(&[]), &q)
            .unwrap();
        assert_eq!(next["num"], json!(2));
        assert_eq!(store.get("r1").unwrap().unwrap().answers["num"], json!(1));
    }

    #[test]
    fn deleted_response_frees_its_payment_id() {
        // Deleting removes the row, so its payment id can be saved again.
        // Refunds are handled in Stripe; this documents the behavior.
        let (_dir, mut store) = number_store();
        store
            .insert_paid("r1", "h1", 1, &answers(&[]), &[], "pi_1")
            .unwrap();
        assert!(store.delete("r1").unwrap());
        assert_eq!(store.find_by_payment("pi_1").unwrap(), None);
        let again = store
            .insert_paid("r2", "h2", 2, &answers(&[]), &[], "pi_1")
            .unwrap();
        assert_eq!(again, InsertPaid::Inserted);
    }

    #[test]
    fn response_json_carries_the_payment_id() {
        let (_dir, mut store) = number_store();
        store
            .insert_paid("r1", "h1", 1, &answers(&[]), &[], "pi_1")
            .unwrap();
        store.insert("r2", "h2", 2, &answers(&[])).unwrap();

        let paid = response_json(&store.get("r1").unwrap().unwrap());
        assert_eq!(paid["payment_id"], json!("pi_1"));
        let free = response_json(&store.get("r2").unwrap().unwrap());
        assert_eq!(free["payment_id"], Value::Null);
    }

    #[test]
    fn text_is_capped_and_extra_column_filters_are_ignored() {
        let (_dir, mut store) = number_store();
        let long = "a".repeat(MAX_SEARCH_CHARS);
        store
            .insert("r1", "h1", 1, &answers(&[("q", json!(long))]))
            .unwrap();
        // 201 characters are cut to 200, so the longer search still finds it.
        let too_long = "a".repeat(MAX_SEARCH_CHARS + 1);
        assert_eq!(store.count_filtered(&text_filter(&too_long)).unwrap(), 1);

        let mut stored = Map::new();
        for i in 0..10 {
            stored.insert(format!("q{i}"), json!("v"));
        }
        store.insert("r2", "h2", 2, &stored).unwrap();
        let mut column: Vec<(String, FilterOp, String)> = (0..10)
            .map(|i| (format!("q{i}"), FilterOp::Equals, "v".to_string()))
            .collect();
        // The eleventh filter asks about a question nobody answered. It is
        // ignored, so r2 still matches.
        column.push(("missing".to_string(), FilterOp::Equals, "v".to_string()));
        let filter = ResponseFilter {
            column,
            ..Default::default()
        };
        assert_eq!(
            filtered_ids(store.page_filtered(0, 10, &filter).unwrap()),
            vec!["r2"]
        );
    }
}
